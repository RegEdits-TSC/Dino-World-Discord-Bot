import * as control from '../src/modules/park/control-key.js';
import { adminReset } from '../src/modules/admin/service.js';
import { beginDeletion, resolveDeletion } from '../src/modules/account/service.js';
import { describe, it, expect, vi } from 'vitest';
import { MessageFlags, type ButtonInteraction } from 'discord.js';
import { eq, and } from 'drizzle-orm';
import { makeCtx, fakeCommand, fakeButton, replyText, testRegistry } from './harness.js';
import { routeInteraction } from '../src/core/router.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import { schema } from '../src/core/db/index.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { fightFrames } from '../src/modules/battles/embeds.js';
import { battlesModule } from '../src/modules/battles/index.js';

// fightFrames is a pass-through spy by default (calls the real implementation),
// so every other test in this file is unaffected. Only the render-failure test
// below overrides a single call via mockImplementationOnce.
vi.mock('../src/modules/battles/embeds.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/modules/battles/embeds.js')>();
  return { ...actual, fightFrames: vi.fn(actual.fightFrames) };
});

const battleCmd = battlesModule.commands[0];
const battleButtons = battlesModule.components[0];

function seedFighter(ctx: ReturnType<typeof makeCtx>, userId = 'u1'): number {
  getOrCreateUser(ctx, userId, userId);
  ctx.db.insert(schema.dinos).values({
    userId, speciesId: 'tyrannosaurus', lastFedAt: ctx.now(), hatchedAt: ctx.now(),
  }).run();
  const rows = ctx.db.select().from(schema.dinos).where(eq(schema.dinos.userId, userId)).all();
  return rows[rows.length - 1].id;
}

describe('/battle fight cinematic', () => {
  it('plays exactly 1 defer + 4 editReply frames (instant sleep)', async () => {
    const ctx = makeCtx();
    const dino = seedFighter(ctx);
    const fake = fakeCommand({ name: 'battle', sub: 'fight', user: 'u1',
      options: { stage: 'coastal_dig_1', dino1: dino } });
    await battleCmd.execute(ctx, fake.asChatInput());
    expect(fake.deferOpts).toHaveLength(1);
    expect(fake.replies).toHaveLength(4);   // every payload auto-validated by the harness
  });
  it('files attach on F1 and F4 only; F4 uploads exactly what its embed references', async () => {
    const ctx = makeCtx();
    const dino = seedFighter(ctx);
    const fake = fakeCommand({ name: 'battle', sub: 'fight', user: 'u1',
      options: { stage: 'coastal_dig_1', dino1: dino } });
    await battleCmd.execute(ctx, fake.asChatInput());
    for (const frame of fake.replies.slice(1, 3)) {
      expect(frame).not.toHaveProperty('files');       // would clear F1's uploads on edit
      expect(frame).not.toHaveProperty('attachments');
    }
    const f4 = fake.replies[3] as {
      files?: Array<{ name: string | null }>; attachments?: unknown[];
      embeds: Array<{ toJSON(): { image?: { url: string }; thumbnail?: { url: string } } }>;
    };
    expect(f4.attachments).toEqual([]);                // drops F1's chapter banner
    // Two files: the outcome banner (image) and the lead enemy's own portrait
    // (thumbnail). Asserted as a set — append order is not a contract.
    // compsognathus ships its own portrait as of Task 10 — no longer the shared
    // swift-carnivore archetype art.
    const names = f4.files!.map((f) => f.name);
    expect(names).toHaveLength(2);
    expect(names).toContain('compsognathus.webp');   // coastal_dig_1 leads with compsognathus
    const json = f4.embeds[0].toJSON();
    // The alternation spans the two OUTCOMES, not two faces: this test runs a real fight
    // and does not fix whether it is won. The face is pinned exactly — the banner is
    // seeded on the viewer, and 'u1' resolves to -v3 for battle_victory and battle_defeat
    // alike, so this still matches exactly two strings, as it did before seeding. An
    // unseeded call would resolve to the bare base file and no longer match.
    expect(json.image!.url).toMatch(/^attachment:\/\/battle_(victory|defeat)-v3\.webp$/);
    expect(json.thumbnail?.url).toBe('attachment://compsognathus.webp');
    expect(names).toContain(json.image!.url.replace('attachment://', ''));
  });
  it('rejects ephemerally with no defer when energy is empty', async () => {
    const ctx = makeCtx({ nowMs: 1_000_000 });
    const dino = seedFighter(ctx);
    ctx.db.update(schema.users).set({ energy: 0, energyUpdatedAt: ctx.now() })
      .where(eq(schema.users.discordId, 'u1')).run();
    const fake = fakeCommand({ name: 'battle', sub: 'fight', user: 'u1',
      options: { stage: 'coastal_dig_1', dino1: dino } });
    await battleCmd.execute(ctx, fake.asChatInput());
    expect(fake.deferOpts).toHaveLength(0);
    expect(fake.replies).toHaveLength(1);
    expect((fake.replies[0] as { flags?: number }).flags).toBe(MessageFlags.Ephemeral);
  });
});

const flush = () => new Promise<void>((r) => setImmediate(r));
function gatedCtx() {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const ctx = makeCtx({ sleep: () => gate });
  return { ctx, release };
}
function firstButtonId(frame: unknown): string {
  const row = (frame as { components: Array<{ toJSON(): { components: Array<{ custom_id: string }> } }> }).components[0];
  return row.toJSON().components[0].custom_id;
}

describe('battle buttons', () => {
  it('prepares rematch progress only while the squad and reset marker are locked', async () => {
    const ctx = makeCtx();
    const f = fakeCommand({ name: 'battle', sub: 'fight', user: 'u1',
      options: { stage: 'coastal_dig_1', dino1: seedFighter(ctx) } });
    await battleCmd.execute(ctx, f.asChatInput());
    const again = fakeButton({ customId: firstButtonId(f.replies[3]), user: 'u1' });
    const locked: boolean[] = [];
    await routeInteraction(ctx, testRegistry, again.asInteraction(), {
      preDispatch(context) { locked.push(context.db.$client.inTransaction); },
    });
    expect(locked).toEqual([true]);
    expect(again.replies).toHaveLength(4);
  });

  it.each([false, true])('closes a rejected first edit across reset (already visible: %s)', async visible => {
    const ctx = makeCtx();
    const f = fakeCommand({ name: 'battle', sub: 'fight', user: 'u1',
      options: { stage: 'coastal_dig_1', dino1: seedFighter(ctx) } });
    const input = f.asChatInput();
    let reject!: (error: Error) => void;
    const gate = new Promise<never>((_, fail) => { reject = fail; });
    const send = input.editReply.bind(input);
    const edit = vi.spyOn(input, 'editReply').mockImplementationOnce(async payload => {
      if (visible) await send(payload);
      return gate;
    });
    const follow = vi.spyOn(input, 'followUp');
    const postDispatch = vi.fn(dailyRouterHooks.postDispatch!);
    const pending = routeInteraction(ctx, testRegistry, f.asInteraction(), { ...dailyRouterHooks, postDispatch });
    await flush();
    expect(edit).toHaveBeenCalledOnce();
    expect(ctx.db.select().from(schema.battleProgress).get()!.attempts).toBe(1);
    if (visible) expect(f.replies[0]).toMatchObject({
      embeds: [expect.anything()], components: [expect.anything()], files: expect.any(Array),
    });
    adminReset(ctx, 'u1');
    reject(new Error('first frame unavailable'));
    await pending;
    const expiry = { content: expect.stringContaining('battle expired'), embeds: [], components: [], attachments: [] };
    expect(edit).toHaveBeenCalledTimes(2);
    expect(edit).toHaveBeenLastCalledWith(expiry);
    expect(f.replies).toHaveLength(visible ? 2 : 1);
    expect(f.replies.at(-1)).toEqual(expiry);
    expect(follow).not.toHaveBeenCalled();
    expect(postDispatch).not.toHaveBeenCalled();
    expect(ctx.db.select().from(schema.battleProgress).all()).toEqual([]);
  });

  it.each([0, 1, 2])('closes the private reset placeholder without rebinding daily progress (%i failed edits)', async failures => {
    const ctx = makeCtx();
    const f = fakeCommand({ name: 'battle', sub: 'fight', user: 'u1',
      options: { stage: 'coastal_dig_1', dino1: seedFighter(ctx) } });
    const input = f.asChatInput();
    const defer = input.deferReply.bind(input);
    const postDispatch = vi.fn(dailyRouterHooks.postDispatch!);
    const edit = vi.spyOn(input, 'editReply');
    const followUp = vi.spyOn(input, 'followUp');
    for (let n = 0; n < failures; n++) edit.mockRejectedValueOnce(new Error('offline'));
    vi.spyOn(input, 'deferReply').mockImplementationOnce(async options => {
      adminReset(ctx, 'u1');
      return defer(options);
    });
    await routeInteraction(ctx, testRegistry, f.asInteraction(), { ...dailyRouterHooks, postDispatch });
    expect(input.deferReply).toHaveBeenCalledOnce();
    expect(postDispatch).not.toHaveBeenCalled();
    expect(f.deferOpts).toEqual([{ flags: MessageFlags.Ephemeral }]);
    const expiry = { content: expect.stringContaining('battle expired'), embeds: [], components: [], attachments: [] };
    expect(edit.mock.calls).toEqual(failures ? [[expiry], [expiry]] : [[expiry]]);
    expect(followUp).not.toHaveBeenCalled();
    expect(f.replies).toEqual(failures === 2 ? [] : [expiry]);
  });

  it('binds the fight and rechecks a rematch inside the write transaction', async () => {
    const ctx = makeCtx();
    const f = fakeCommand({ name: 'battle', sub: 'fight', user: 'u1',
      options: { stage: 'coastal_dig_1', dino1: seedFighter(ctx) } });
    const locked: boolean[] = [];
    const key = control.parkControlKey;
    const spy = vi.spyOn(control, 'parkControlKey').mockImplementation((context, user) => {
      locked.push(context.db.$client.inTransaction);
      return key(context, user);
    });
    try {
      await battleCmd.execute(ctx, f.asChatInput());
      expect(locked[0]).toBe(true);
      locked.length = 0;
      const again = fakeButton({ customId: firstButtonId(f.replies[3]), user: 'u1' });
      await battleButtons.execute(ctx, again.asInteraction() as ButtonInteraction);
      expect(locked.slice(0, 2)).toEqual([true, true]);
      expect(again.replies).toHaveLength(4);
    } finally { spy.mockRestore(); }
  });

  it('leaves a delivered final result usable if its acknowledgement fails before the click', async () => {
    const ctx = makeCtx();
    const f = fakeCommand({ name: 'battle', sub: 'fight', user: 'u1',
      options: { stage: 'coastal_dig_1', dino1: seedFighter(ctx) } });
    const input = f.asChatInput();
    const edit = input.editReply.bind(input);
    vi.spyOn(input, 'editReply').mockImplementation(async payload => {
      const sent = await edit(payload);
      if (f.replies.length === 4) throw new Error('lost final edit acknowledgement');
      return sent;
    });
    await routeInteraction(ctx, testRegistry, f.asInteraction());
    expect(input.editReply).toHaveBeenCalledTimes(4);
    expect(f.replies[4]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('Fight saved') });
    const click = () => fakeButton({ customId: firstButtonId(f.replies[3]), user: 'u1' });
    await routeInteraction(ctx, testRegistry, click().asInteraction());
    await routeInteraction(ctx, testRegistry, click().asInteraction());
    expect(ctx.db.select().from(schema.battleProgress).get()!.attempts).toBe(2);
  });

  it('acknowledges a queued Skip without overwriting a rematch already on the message', async () => {
    const ctx = makeCtx();
    const f = fakeCommand({ name: 'battle', sub: 'fight', user: 'u1',
      options: { stage: 'coastal_dig_1', dino1: seedFighter(ctx) } });
    const input = f.asChatInput();
    const edit = input.editReply.bind(input);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(input, 'editReply').mockImplementation(async payload => {
      const sent = await edit(payload);
      if (f.replies.length === 4) await gate;
      return sent;
    });
    const pending = routeInteraction(ctx, testRegistry, f.asInteraction());
    await flush();
    const skip = fakeButton({ customId: firstButtonId(f.replies[0]), user: 'u1' });
    const skipping = routeInteraction(ctx, testRegistry, skip.asInteraction());
    const click = fakeButton({ customId: firstButtonId(f.replies[3]), user: 'u1' });
    try { await routeInteraction(ctx, testRegistry, click.asInteraction()); }
    finally { release(); await Promise.all([skipping, pending]); }
    expect(click.replies).toHaveLength(4);
    expect(skip.replies).toHaveLength(0);
    expect(skip.deferOpts).toEqual([{ kind: 'update' }]);
  });

  it('expires the result on an in-place admin reset even before a new squad fights', async () => {
    const ctx = makeCtx();
    const f = fakeCommand({ name: 'battle', sub: 'fight', user: 'u1',
      options: { stage: 'coastal_dig_1', dino1: seedFighter(ctx) } });
    await routeInteraction(ctx, testRegistry, f.asInteraction());
    adminReset(ctx, 'u1');
    const before = ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
    const click = fakeButton({ customId: firstButtonId(f.replies[3]), user: 'u1' });
    await routeInteraction(ctx, testRegistry, click.asInteraction(), dailyRouterHooks);
    expect(replyText(click.replies[0])).toContain('/battle fight');
    expect(ctx.db.$client.prepare('SELECT total_changes()').pluck().get()).toBe(before);
  });

  it('shows the selected squad in order on the result that offers the rematch', async () => {
    const ctx = makeCtx();
    const first = seedFighter(ctx), second = seedFighter(ctx);
    for (const [id, nickname] of [[first, 'Oak'], [second, 'Pine']] as const) {
      ctx.db.update(schema.dinos).set({ nickname }).where(eq(schema.dinos.id, id)).run();
    }
    const f = fakeCommand({ name: 'battle', sub: 'fight', user: 'u1',
      options: { stage: 'coastal_dig_1', dino1: second, dino2: first } });
    await battleCmd.execute(ctx, f.asChatInput());
    expect(firstButtonId(f.replies[3])).toContain('battle:again:');
    const frame = f.replies[3] as { embeds: Array<{ toJSON(): { fields?: Array<{ name: string; value: string }> } }> };
    const squad = frame.embeds[0].toJSON().fields?.find(field => field.name === 'Your squad');
    expect(squad?.value).toMatch(/Pine.*Tyrannosaurus\n.*Oak.*Tyrannosaurus/);
  });

  it('does not clear a newer rematch when Discord loses the previous final edit acknowledgement', async () => {
    const ctx = makeCtx();
    const f = fakeCommand({ name: 'battle', sub: 'fight', user: 'u1',
      options: { stage: 'coastal_dig_1', dino1: seedFighter(ctx) } });
    const input = f.asChatInput();
    let rematchFrames = 0;
    const edit = input.editReply.bind(input);
    vi.spyOn(input, 'editReply').mockImplementation(async payload => {
      const sent = await edit(payload);
      if (f.replies.length === 4) {
        const click = fakeButton({ customId: firstButtonId(payload), user: 'u1' });
        await routeInteraction(ctx, testRegistry, click.asInteraction());
        rematchFrames = click.replies.length;
        throw new Error('lost acknowledgement');
      }
      return sent;
    });
    await routeInteraction(ctx, testRegistry, f.asInteraction());
    expect(ctx.db.select().from(schema.battleProgress).get()!.attempts).toBe(2);
    expect(rematchFrames).toBe(4);
    expect(f.replies).toHaveLength(4);
  });

  it('never refreshes replacement park progress when the previous campaign finishes', async () => {
    const { ctx, release } = gatedCtx();
    const f = fakeCommand({ name: 'battle', sub: 'fight', user: 'u1',
      options: { stage: 'coastal_dig_1', dino1: seedFighter(ctx) } });
    const postDispatch = vi.fn(dailyRouterHooks.postDispatch!);
    const pending = routeInteraction(ctx, testRegistry, f.asInteraction(), { ...dailyRouterHooks, postDispatch });
    await flush();
    expect(f.replies).toHaveLength(1);
    resolveDeletion(ctx, 'u1', beginDeletion(ctx, 'u1')!, true);
    seedFighter(ctx);
    const changes = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
    const before = changes();
    release();
    await pending;
    expect(postDispatch).not.toHaveBeenCalled();
    expect(changes()).toBe(before);
    expect(f.replies).toHaveLength(1);
  });

  it('keeps the latest squad when a previous fight acknowledgement arrives later', async () => {
    const ctx = makeCtx();
    const fight = () => fakeCommand({ name: 'battle', sub: 'fight', user: 'u1', guild: 'g',
      options: { stage: 'coastal_dig_1', dino1: seedFighter(ctx) } });
    const earlier = fight(), latest = fight();
    const input = earlier.asChatInput();
    const defer = input.deferReply.bind(input);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(input, 'deferReply').mockImplementationOnce(async () => {
      await gate;
      return defer({ flags: MessageFlags.Ephemeral });
    });
    const pending = routeInteraction(ctx, testRegistry, earlier.asInteraction());
    try { await routeInteraction(ctx, testRegistry, latest.asInteraction()); }
    finally { release(); await pending; }
    const attempt = async (frame: unknown) => {
      const i = fakeButton({ customId: firstButtonId(frame), user: 'u1', guild: 'g', ephemeral: true });
      await routeInteraction(ctx, testRegistry, i.asInteraction());
      return i;
    };
    expect((await attempt(earlier.replies[3])).replyKinds).toEqual(['reply']);
    expect((await attempt(latest.replies[3])).replies).toHaveLength(4);
    expect(ctx.db.select().from(schema.battleProgress).get()!.attempts).toBe(3);
  });

  it('keeps chapter navigation and battle controls off old public messages without writes', async () => {
    const ctx = makeCtx();
    const dino = seedFighter(ctx);
    const start = fakeCommand({ name: 'battle', sub: 'fight', user: 'u1', guild: 'g',
      options: { stage: 'coastal_dig_1', dino1: dino } });
    await routeInteraction(ctx, testRegistry, start.asInteraction());
    expect(start.deferOpts).toEqual([{ flags: MessageFlags.Ephemeral }]);
    const before = ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
    for (const customId of [firstButtonId(start.replies[0]), firstButtonId(start.replies[3]), 'battle:chapter:u1:1']) {
      const old = fakeButton({ customId, user: 'u1', guild: 'g', ephemeral: false });
      await routeInteraction(ctx, testRegistry, old.asInteraction(), dailyRouterHooks);
      expect(old.replyKinds).toEqual(['reply']);
      expect(old.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('/battle') });
      expect(old.replies[0]).not.toHaveProperty('embeds');
    }
    expect(ctx.db.$client.prepare('SELECT total_changes()').pluck().get()).toBe(before);
  });

  it('spends energy once per latest private result and never substitutes another squad', async () => {
    const ctx = makeCtx();
    const first = seedFighter(ctx), second = seedFighter(ctx);
    const fight = async (dino1: number) => {
      const f = fakeCommand({ name: 'battle', sub: 'fight', user: 'u1', guild: 'g',
        options: { stage: 'coastal_dig_1', dino1 } });
      await routeInteraction(ctx, testRegistry, f.asInteraction());
      return firstButtonId(f.replies[3]);
    };
    const again = (customId: string) => fakeButton({ customId, user: 'u1', guild: 'g', ephemeral: true });
    const firstCard = await fight(first);
    const latest = await fight(second);
    expect(firstCard).not.toBe(latest);
    const before = ctx.db.select().from(schema.dinos).all();
    const stale = again(firstCard);
    await routeInteraction(ctx, testRegistry, stale.asInteraction(), dailyRouterHooks);
    expect(replyText(stale.replies[0])).toContain('/battle fight');
    expect(ctx.db.select().from(schema.dinos).all()).toEqual(before);
    const a = again(latest), b = again(latest);
    await Promise.all([a, b].map(i => routeInteraction(ctx, testRegistry, i.asInteraction())));
    expect(a.replies).toHaveLength(4);
    expect(b.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('/battle fight') });
    expect(ctx.db.select().from(schema.users).get()!.energy).toBe(7);
    expect(ctx.db.select().from(schema.battleProgress).get()!.attempts).toBe(3);
    const next = firstButtonId(a.replies[3]);
    expect(next).not.toBe(latest);
    await routeInteraction(ctx, testRegistry, again(next).asInteraction());
    expect(ctx.db.select().from(schema.battleProgress).get()!.attempts).toBe(4);
    expect(ctx.db.select().from(schema.dinos).where(eq(schema.dinos.id, first)).get()!.battleXp)
      .toBe(before.find(d => d.id === first)!.battleXp);
  });

  it('consumes a rematch before a failed defer and privately explains the saved fight', async () => {
    const ctx = makeCtx();
    const dino = seedFighter(ctx);
    const start = fakeCommand({ name: 'battle', sub: 'fight', user: 'u1', guild: 'g',
      options: { stage: 'coastal_dig_1', dino1: dino } });
    await routeInteraction(ctx, testRegistry, start.asInteraction());
    const again = () => fakeButton({ customId: firstButtonId(start.replies[3]), user: 'u1', guild: 'g', ephemeral: true });
    const lost = again();
    vi.spyOn(lost.asInteraction() as ButtonInteraction, 'deferUpdate').mockRejectedValueOnce(new Error('offline'));
    await routeInteraction(ctx, testRegistry, lost.asInteraction());
    expect(lost.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('Rematch saved') });
    await routeInteraction(ctx, testRegistry, again().asInteraction());
    expect(ctx.db.select().from(schema.battleProgress).get()!.attempts).toBe(2);
  });

  it('skip: wrong user is rejected ephemerally; owner jumps to F4 and the loop short-circuits', async () => {
    const { ctx, release } = gatedCtx();
    const dino = seedFighter(ctx);
    const fake = fakeCommand({ name: 'battle', sub: 'fight', user: 'u1',
      options: { stage: 'coastal_dig_1', dino1: dino } });
    const playing = battleCmd.execute(ctx, fake.asChatInput());
    await flush();
    expect(fake.replies).toHaveLength(1);            // F1 posted, loop parked on sleep
    const skipId = firstButtonId(fake.replies[0]);
    expect(skipId).toMatch(/^battle:skip:u1:/);

    const intruder = fakeButton({ customId: skipId, user: 'u2' });
    await battleButtons.execute(ctx, intruder.asInteraction() as unknown as ButtonInteraction);
    expect((intruder.replies[0] as { flags?: number }).flags).toBe(MessageFlags.Ephemeral);

    const owner = fakeButton({ customId: skipId, user: 'u1' });
    await battleButtons.execute(ctx, owner.asInteraction() as unknown as ButtonInteraction);
    expect(owner.deferOpts).toEqual([{ kind: 'update' }]);
    expect(owner.replyKinds).toEqual(['editReply']);
    expect(firstButtonId(owner.replies[0])).toMatch(/^battle:again:u1:coastal_dig_1:[0-9a-f]{24}$/);

    release();
    await playing;
    expect(fake.replies).toHaveLength(1);            // no F2-F4 edits after skip
  });
  it('never queues a duplicate result behind a final edit already in flight', async () => {
    const ctx = makeCtx();
    const f = fakeCommand({ name: 'battle', sub: 'fight', user: 'u1',
      options: { stage: 'coastal_dig_1', dino1: seedFighter(ctx) } });
    const input = f.asChatInput();
    const edit = input.editReply.bind(input);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let visible: unknown;
    vi.spyOn(input, 'editReply').mockImplementation(async payload => {
      const sent = await edit(payload);
      visible = payload;
      if (f.replies.length === 4) await gate;
      return sent;
    });
    const pending = battleCmd.execute(ctx, input);
    await flush();
    const skip = fakeButton({ customId: firstButtonId(f.replies[0]), user: 'u1' });
    const button = skip.asInteraction() as ButtonInteraction;
    const update = button.editReply.bind(button);
    vi.spyOn(button, 'editReply').mockImplementation(async payload => { visible = payload; return update(payload); });
    const skipping = battleButtons.execute(ctx, button);
    await flush();
    const rematch = fakeButton({ customId: firstButtonId(visible), user: 'u1' });
    try {
      expect(skip.deferOpts).toEqual([{ kind: 'update' }]);
      await battleButtons.execute(ctx, rematch.asInteraction() as ButtonInteraction);
      visible = rematch.replies[3];
    } finally { release(); await Promise.all([pending, skipping]); }
    expect(button.editReply).not.toHaveBeenCalled();
    expect(skip.replies).toHaveLength(0);
    expect(firstButtonId(visible)).toBe(firstButtonId(rematch.replies[3]));
    expect(firstButtonId(visible)).not.toBe(firstButtonId(f.replies[3]));
  });
  it('skip landing mid-beat-frame is queued behind it, so F4 is strictly the last edit sent', async () => {
    // entry.skipped is only consulted between frames, so a Skip that lands while a
    // beat frame's editReply is already in flight cannot stop that PATCH — the two
    // requests race. Losing that race is not cosmetic: F4 replaces the message's
    // whole attachment set, so a beat frame landing AFTER F4 restores an embed
    // pointing at attachment://coastal_dig-banner.webp that F4 already dropped —
    // a permanently broken image on the final message. Every edit is therefore
    // serialized per presentation; this pins the resulting order.
    const ctx = makeCtx();
    const dino = seedFighter(ctx);
    const fake = fakeCommand({ name: 'battle', sub: 'fight', user: 'u1',
      options: { stage: 'coastal_dig_1', dino1: dino } });
    const interaction = fake.asChatInput();
    const patchable = interaction as unknown as { editReply: (payload: unknown) => Promise<unknown> };
    const realEditReply = patchable.editReply.bind(patchable);
    const order: string[] = [];
    let edits = 0;
    let releaseF2!: () => void;
    const f2Gate = new Promise<void>((r) => { releaseF2 = r; });
    patchable.editReply = async (payload: unknown) => {
      const label = `frame-${++edits}`;
      if (edits === 2) await f2Gate;   // park F2 "in flight" so a Skip can race it
      order.push(label);
      return realEditReply(payload);
    };

    const playing = battleCmd.execute(ctx, interaction);
    await flush();
    expect(order).toEqual(['frame-1']);      // F1 landed, F2 issued and parked
    expect(edits).toBe(2);

    const skip = fakeButton({ customId: firstButtonId(fake.replies[0]), user: 'u1' });
    const skipping = battleButtons.execute(ctx, skip.asInteraction() as unknown as ButtonInteraction)
      .then(() => { order.push('skip-f4'); });
    await flush();
    expect(skip.deferOpts).toEqual([{ kind: 'update' }]);
    expect(order).toEqual(['frame-1']);      // F4 queued behind the in-flight F2, not sent

    releaseF2();
    await skipping;
    await playing;

    expect(order).toEqual(['frame-1', 'frame-2', 'skip-f4']);   // F4 last, always
    expect(fake.replies).toHaveLength(2);    // the loop sent no F3/F4 after the skip
    expect(skip.replies).toHaveLength(1);
    expect(firstButtonId(skip.replies[0])).toMatch(/^battle:again:u1:coastal_dig_1:[0-9a-f]{24}$/);
  });
  it('again: re-runs the full fight on the same message via deferUpdate', async () => {
    const ctx = makeCtx();
    const dino = seedFighter(ctx);
    const fake = fakeCommand({ name: 'battle', sub: 'fight', user: 'u1',
      options: { stage: 'coastal_dig_1', dino1: dino } });
    await battleCmd.execute(ctx, fake.asChatInput());
    const again = fakeButton({ customId: firstButtonId(fake.replies[3]), user: 'u1' });
    await battleButtons.execute(ctx, again.asInteraction() as unknown as ButtonInteraction);
    expect(again.deferOpts).toHaveLength(1);         // deferUpdate, not a fresh reply
    expect(again.replies).toHaveLength(4);           // full 4-frame replay
  });
  it('an earlier park’s rematch card cannot spend energy after the returning player fights the same stage', async () => {
    const ctx = makeCtx();
    const fight = async () => {
      const dino = seedFighter(ctx);
      const f = fakeCommand({ name: 'battle', sub: 'fight', user: 'u1', options: { stage: 'coastal_dig_1', dino1: dino } });
      await battleCmd.execute(ctx, f.asChatInput());
      return firstButtonId(f.replies[3]);
    };
    const old = await fight();
    resolveDeletion(ctx, 'u1', beginDeletion(ctx, 'u1')!, true);
    expect(await fight()).not.toBe(old);
    const energy = () => ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'u1')).get()!.energy;
    const before = energy();
    const click = fakeButton({ customId: old, user: 'u1' });
    await battleButtons.execute(ctx, click.asInteraction() as ButtonInteraction);
    expect(replyText(click.replies[0])).toMatch(/expired/);
    expect(energy()).toBe(before);
  });

  it('again: respects the energy gate with an ephemeral rejection', async () => {
    const ctx = makeCtx({ nowMs: 1_000_000 });
    const dino = seedFighter(ctx);
    const fake = fakeCommand({ name: 'battle', sub: 'fight', user: 'u1',
      options: { stage: 'coastal_dig_1', dino1: dino } });
    await battleCmd.execute(ctx, fake.asChatInput());
    ctx.db.update(schema.users).set({ energy: 0, energyUpdatedAt: ctx.now() })
      .where(eq(schema.users.discordId, 'u1')).run();
    const again = fakeButton({ customId: firstButtonId(fake.replies[3]), user: 'u1' });
    await battleButtons.execute(ctx, again.asInteraction() as unknown as ButtonInteraction);
    expect(again.deferOpts).toHaveLength(0);
    expect(again.replies).toHaveLength(1);
    expect((again.replies[0] as { flags?: number }).flags).toBe(MessageFlags.Ephemeral);
    // Pin the actual reason: this must be runFight's energy rejection, not the
    // identically-shaped "that battle expired" lastSquads-miss message — the
    // shape alone can't distinguish the two, so this test needs the content.
    expect(replyText(again.replies[0])).toMatch(/energy/i);
  });
  it('skip: a forged customId cannot hijack another user\'s live presentation', async () => {
    // The customId's owner segment is attacker-controlled (u1 can craft any
    // customId naming themselves as owner). If the presentation id it points
    // at happens to be live for a DIFFERENT user (pid reuse after a restart,
    // modeled here as a forged customId referencing a real concurrent pid),
    // the handler must check the record's own stored owner, not just the
    // customId, before mutating or exposing it.
    const { ctx, release } = gatedCtx();
    const dinoU2 = seedFighter(ctx, 'u2');
    const fakeU2 = fakeCommand({ name: 'battle', sub: 'fight', user: 'u2',
      options: { stage: 'coastal_dig_1', dino1: dinoU2 } });
    const playingU2 = battleCmd.execute(ctx, fakeU2.asChatInput());
    await flush();
    expect(fakeU2.replies).toHaveLength(1);           // u2's F1 posted, loop parked on sleep
    const u2SkipId = firstButtonId(fakeU2.replies[0]);
    const pid = u2SkipId.split(':')[3];
    const forged = `battle:skip:u1:${pid}`;            // owner segment forged to u1; pid is u2's

    const attacker = fakeButton({ customId: forged, user: 'u1' });
    await battleButtons.execute(ctx, attacker.asInteraction() as unknown as ButtonInteraction);
    // The customId-owner check passes (u1 clicked, u1 is named), but the
    // record belongs to u2 — treated as stale/foreign: cosmetic no-op only.
    expect(attacker.deferOpts).toHaveLength(1);
    expect(attacker.replies).toHaveLength(0);

    release();
    await playingU2;
    // u2's cinematic must complete undisturbed — the forged click must not
    // have flipped u2's entry.skipped.
    expect(fakeU2.replies).toHaveLength(4);
  });
  it('render failure after the commit is disclosed honestly, not as "nothing was charged"', async () => {
    const ctx = makeCtx();
    const dino = seedFighter(ctx);
    const fake = fakeCommand({ name: 'battle', sub: 'fight', user: 'u1',
      options: { stage: 'coastal_dig_1', dino1: dino } });
    vi.mocked(fightFrames).mockImplementationOnce(() => { throw new Error('render boom'); });

    await battleCmd.execute(ctx, fake.asChatInput());

    expect(fake.deferOpts).toHaveLength(1);            // still deferred first
    expect(fake.replies).toHaveLength(1);              // the honest fallback message
    expect(replyText(fake.replies[0])).toMatch(/already resolved/i);
    expect(replyText(fake.replies[0])).not.toMatch(/nothing was charged/i);

    // runFight committed before fightFrames ever ran — the render failure
    // must not roll any of that back.
    const progress = ctx.db.select().from(schema.battleProgress)
      .where(and(eq(schema.battleProgress.userId, 'u1'), eq(schema.battleProgress.stageId, 'coastal_dig_1')))
      .get();
    expect(progress).toBeTruthy();
    expect(progress!.attempts).toBe(1);
  });
});

describe('/battle chapters', () => {
  it('replies with the frontier chapter page including stages and energy', async () => {
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'u1');
    const fake = fakeCommand({ name: 'battle', sub: 'chapters', user: 'u1' });
    await battleCmd.execute(ctx, fake.asChatInput());
    expect(fake.replies).toHaveLength(1);
    expect(fake.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    const embed = (fake.replies[0] as { embeds: Array<{ toJSON(): { title?: string; fields?: Array<{ name: string; value: string }> } }> })
      .embeds[0].toJSON();
    expect(embed.title).toContain('Chapter 1');
    expect(embed.fields!.find((f) => f.name === 'Energy')!.value).toContain('⚡ 10/10');
  });
  it('nav is owner-locked and updates to the requested chapter in place', async () => {
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'u1');
    const intruder = fakeButton({ customId: 'battle:chapter:u1:1', user: 'u2' });
    await battleButtons.execute(ctx, intruder.asInteraction() as unknown as ButtonInteraction);
    expect((intruder.replies[0] as { flags?: number }).flags).toBe(MessageFlags.Ephemeral);
    const owner = fakeButton({ customId: 'battle:chapter:u1:1', user: 'u1' });
    await battleButtons.execute(ctx, owner.asInteraction() as unknown as ButtonInteraction);
    expect(owner.replies).toHaveLength(1);   // i.update
    const embed = (owner.replies[0] as { embeds: Array<{ toJSON(): { title?: string } }> }).embeds[0].toJSON();
    expect(embed.title).toContain('Chapter 2');
  });
});
