import { shareId } from './leaderboard-guild.js';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { routeInteraction } from '../src/core/router.js';
import { settleEscapes } from '../src/modules/park/escapes.js';
import { rescueDino } from '../src/modules/care/service.js';
import { adminReset } from '../src/modules/admin/service.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { MessageFlags, type ButtonInteraction } from 'discord.js';
import { makeCtx, fakeCommand, fakeButton, replyText, testRegistry } from './harness.js';
import { escapeAt } from '../src/core/clock.js';
import { getOrCreateUser, buildLot, toClockDinos } from '../src/modules/park/service.js';
import { renameDino, assignDino, unassignDino, decorateLot, paddockCapacity, listDinos, AssignError, DietMismatchError } from '../src/modules/park/dinos.js';
import { parkModule } from '../src/modules/park/index.js';
import { schema } from '../src/core/db/index.js';
import { eq } from 'drizzle-orm';

let ctx: ReturnType<typeof makeCtx>;
beforeEach(() => { ctx = makeCtx(); getOrCreateUser(ctx, 'u1', 'Reg'); ctx.economy.apply('u1', { cash: 50_000 }, 'seed', 0); });
const addDino = () => ctx.db.insert(schema.dinos).values({ userId: 'u1', speciesId: 'triceratops', hunger: 100, lastFedAt: 0, hatchedAt: 0 }).returning().get();

type CollectPayload = {
  embeds: Array<{ toJSON(): { description?: string; image?: { url: string } } }>;
  files?: Array<{ name: string | null }>;
  flags?: number;
};

describe('dino assignment', () => {
  it('assigns a dino to a paddock and blocks past capacity (2×level)', () => {
    const lot = buildLot(ctx, 'u1', 'herbivore_paddock');   // level 1 → capacity 2
    expect(paddockCapacity(1)).toBe(2);
    assignDino(ctx, 'u1', addDino().id, lot.id);
    assignDino(ctx, 'u1', addDino().id, lot.id);
    expect(() => assignDino(ctx, 'u1', addDino().id, lot.id)).toThrow(AssignError);
  });
  it('re-assigning a dino to the full lot it already occupies is a no-op, not a "full" error', () => {
    const lot = buildLot(ctx, 'u1', 'herbivore_paddock');   // capacity 2
    const a = addDino(); const b = addDino();
    assignDino(ctx, 'u1', a.id, lot.id);
    assignDino(ctx, 'u1', b.id, lot.id);                    // lot now full (2/2)
    expect(() => assignDino(ctx, 'u1', a.id, lot.id)).not.toThrow();   // a is already there
    expect(ctx.db.select().from(schema.dinos).where(eq(schema.dinos.id, a.id)).get()!.lotId).toBe(lot.id);
  });
  it('rejects assigning to a facility lot', () => {
    const vc = buildLot(ctx, 'u1', 'visitor_center');
    expect(() => assignDino(ctx, 'u1', addDino().id, vc.id)).toThrow(AssignError);
  });
  it('unassign clears the lot', () => {
    const lot = buildLot(ctx, 'u1', 'herbivore_paddock');
    const d = addDino(); assignDino(ctx, 'u1', d.id, lot.id);
    unassignDino(ctx, 'u1', d.id);
    expect(ctx.db.select().from(schema.dinos).where(eq(schema.dinos.id, d.id)).get()!.lotId).toBeNull();
  });
  it('decorateLot charges cost and appends decor', () => {
    const lot = buildLot(ctx, 'u1', 'herbivore_paddock');
    decorateLot(ctx, 'u1', lot.id, 'palm_tree');
    expect(ctx.db.select().from(schema.lots).where(eq(schema.lots.id, lot.id)).get()!.decor).toEqual(['palm_tree']);
  });
  // Regression for a bug that shipped invisibly: decorateLot stores the decor KIND
  // slug ('grass_tuft', 'palm_tree', ...), and paddockFit must map each slug through
  // DECOR to its own biomeTags before comparing against the species' — comparing the
  // stored slug directly against biomeTags (the old, broken comparison) can never
  // match, since decor kinds and biome tags are disjoint vocabularies. Goes through
  // decorateLot's real storage shape end-to-end via listDinos, not a hand-built
  // ClockDino, so it would have caught the original bug.
  it('decor matching the species biome raises comfort to fit 1.0, via decorateLot\'s real storage shape', () => {
    const lot = buildLot(ctx, 'u1', 'herbivore_paddock');
    const d = ctx.db.insert(schema.dinos).values({
      userId: 'u1', lotId: lot.id, speciesId: 'gallimimus', hunger: 100, lastFedAt: 0, hatchedAt: 0,
    }).returning().get();
    decorateLot(ctx, 'u1', lot.id, 'grass_tuft');   // Grass Tuft is tagged 'plains', matching Gallimimus
    const row = listDinos(ctx, 'u1').find((x) => x.dino.id === d.id)!;
    expect(row.comfort).toBeCloseTo(1.0);
  });
  it('non-biome-matching decor leaves comfort at fit 0.75, via decorateLot\'s real storage shape', () => {
    const lot = buildLot(ctx, 'u1', 'herbivore_paddock');
    const d = ctx.db.insert(schema.dinos).values({
      userId: 'u1', lotId: lot.id, speciesId: 'gallimimus', hunger: 100, lastFedAt: 0, hatchedAt: 0,
    }).returning().get();
    decorateLot(ctx, 'u1', lot.id, 'palm_tree');    // Palm Tree is tagged 'forest' — Gallimimus is 'plains'
    const row = listDinos(ctx, 'u1').find((x) => x.dino.id === d.id)!;
    expect(row.comfort).toBeCloseTo(0.75);
  });
  it('listDinos returns each dino paired with species and comfort', () => {
    const lot = buildLot(ctx, 'u1', 'herbivore_paddock');
    const d = addDino(); assignDino(ctx, 'u1', d.id, lot.id);
    addDino();                                       // one unassigned
    const list = listDinos(ctx, 'u1');
    expect(list).toHaveLength(2);
    const assigned = list.find((x) => x.dino.id === d.id)!;
    expect(assigned.species.id).toBe('triceratops');
    expect(assigned.comfort).toBeGreaterThan(0);     // assigned + fed
  });
  it('reports enrichment alongside comfort', () => {
    const lot = buildLot(ctx, 'u1', 'herbivore_paddock');
    decorateLot(ctx, 'u1', lot.id, 'palm_tree');
    decorateLot(ctx, 'u1', lot.id, 'fern');           // palm_tree + fern both match triceratops' forest tag
    const d = addDino(); assignDino(ctx, 'u1', d.id, lot.id);
    const rows = listDinos(ctx, 'u1');
    expect(rows[0].comfort).toBeCloseTo(1.05);
    expect(rows[0].enrichment).toBe(1.05);
  });
  it('the roster row clamps comfort at 100% and shows the rung separately', async () => {
    const lot = buildLot(ctx, 'u1', 'herbivore_paddock');
    decorateLot(ctx, 'u1', lot.id, 'palm_tree');
    decorateLot(ctx, 'u1', lot.id, 'fern');
    const d = addDino(); assignDino(ctx, 'u1', d.id, lot.id);
    const i = fakeCommand({ name: 'dino', sub: 'list', user: 'u1' });
    await parkModule.commands.find((c) => c.data.name === 'dino')!.execute(ctx, i.asChatInput());
    const text = JSON.stringify(i.replies[0]);
    expect(text).toContain('100% comfort');
    expect(text).toContain('enriched +5%');
    expect(text).not.toContain('105% comfort');
  });
});

describe('park dino commands', () => {
  it('/dino assign via command puts a dino in a paddock', async () => {
    const lot = buildLot(ctx, 'u1', 'herbivore_paddock');
    const d = ctx.db.insert(schema.dinos).values({ userId: 'u1', speciesId: 'triceratops', hunger: 100, lastFedAt: 0, hatchedAt: 0 }).returning().get();
    const dinoCmd = parkModule.commands.find((c) => c.data.name === 'dino')!;
    const i = fakeCommand({ name: 'dino', sub: 'assign', user: 'u1', options: { dino: d.id, lot: lot.id } });
    renameDino(ctx, 'u1', d.id, 'Willow');
    await dinoCmd.execute(ctx, i.asChatInput());
    expect(i.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    expect(replyText(i.replies[0])).toContain('Willow (Triceratops)');
    expect(replyText(i.replies[0])).toContain(`lot #${lot.id} · Herbivore Paddock`);
    expect(ctx.db.select().from(schema.dinos).where(eq(schema.dinos.id, d.id)).get()!.lotId).toBe(lot.id);
  });

  it('/dino assign settles escapes first, so a logically-escaped dino is rejected', async () => {
    const lot = buildLot(ctx, 'u1', 'herbivore_paddock');   // no decor → fit 0.75
    const d = ctx.db.insert(schema.dinos).values({ userId: 'u1', lotId: lot.id, speciesId: 'triceratops', hunger: 100, lastFedAt: 0, hatchedAt: 0 }).returning().get();
    ctx.setNow(60 * 3_600_000);                             // past escape (40h) — but escapedAt still null
    const dinoCmd = parkModule.commands.find((c) => c.data.name === 'dino')!;
    const i = fakeCommand({ name: 'dino', sub: 'assign', user: 'u1', options: { dino: d.id, lot: lot.id } });
    await dinoCmd.execute(ctx, i.asChatInput());
    // settle ran first → dino stamped escaped → assignDino throws AssignError → ephemeral reply, no silent success
    const reply = i.replies[0] as { flags?: unknown };
    expect(reply.flags).toBeDefined();                      // ephemeral error, not a plain "Assigned."
    expect(ctx.db.select().from(schema.dinos).where(eq(schema.dinos.id, d.id)).get()!.escapedAt).not.toBeNull();
  });

  it('/dino list marks escaped dinos as ESCAPED', async () => {
    const lot = buildLot(ctx, 'u1', 'herbivore_paddock');
    ctx.db.insert(schema.dinos).values({ userId: 'u1', lotId: lot.id, speciesId: 'triceratops', hunger: 100, lastFedAt: 0, hatchedAt: 0, escapedAt: 40 * 3_600_000 }).run();
    const dinoCmd = parkModule.commands.find((c) => c.data.name === 'dino')!;
    const i = fakeCommand({ name: 'dino', sub: 'list', user: 'u1' });
    await dinoCmd.execute(ctx, i.asChatInput());
    const payload = i.replies[0] as { embeds: Array<{ data: { description?: string } }> };
    expect(payload.embeds[0].data.description).toContain('ESCAPED');
  });

  it('/dino list sets the roster banner as the embed image and attaches it', async () => {
    ctx.db.insert(schema.dinos).values({ userId: 'u1', speciesId: 'triceratops', hunger: 100, lastFedAt: 0, hatchedAt: 0 }).run();
    const dinoCmd = parkModule.commands.find((c) => c.data.name === 'dino')!;
    const i = fakeCommand({ name: 'dino', sub: 'list', user: 'u1' });
    await dinoCmd.execute(ctx, i.asChatInput());
    const payload = i.replies[0] as {
      embeds: Array<{ toJSON(): { image?: { url: string } } }>; files?: Array<{ name: string | null }>;
    };
    // Banners are seeded on the viewer's Discord id, so this pins the dino_roster face
    // 'u1' resolves to.
    expect(payload.embeds[0].toJSON().image?.url).toBe('attachment://dino_roster-v3.webp');
    expect(payload.files!.map((f) => f.name)).toEqual(['dino_roster-v3.webp']);
    // An unenriched dino (enrichment exactly 1.0) must carry NO rung: the mark is gated
    // on `enrichment > 1`, and a `>= 1` there would print "enriched +0%" on every row.
    expect(JSON.stringify(i.replies[0])).not.toContain('enriched');
  });

  it('the roster row shows +10% at the three-kind ceiling', async () => {
    const lot = buildLot(ctx, 'u1', 'herbivore_paddock');
    // palm_tree, fern and cycad_grove are three DISTINCT forest kinds → fit 1.10.
    decorateLot(ctx, 'u1', lot.id, 'palm_tree');
    decorateLot(ctx, 'u1', lot.id, 'fern');
    decorateLot(ctx, 'u1', lot.id, 'cycad_grove');
    const d = addDino(); assignDino(ctx, 'u1', d.id, lot.id);
    const i = fakeCommand({ name: 'dino', sub: 'list', user: 'u1' });
    await parkModule.commands.find((c) => c.data.name === 'dino')!.execute(ctx, i.asChatInput());
    const text = JSON.stringify(i.replies[0]);
    expect(text).toContain('100% comfort');
    expect(text).toContain('enriched +10%');
    expect(text).not.toContain('110% comfort');
  });
});

describe('dino list pagination', () => {
  it('page button re-renders the requested page for the owner', async () => {
    for (let n = 0; n < 11; n++) {
      ctx.db.insert(schema.dinos).values({ userId: 'u1', speciesId: 'velociraptor', hunger: 100, lastFedAt: 0, hatchedAt: 0 }).run();
    }
    const b = fakeButton({ customId: 'park:dinos:u1:2', user: 'u1', guild: 'g1' });
    await parkModule.components[0].execute(ctx, b.asInteraction() as never);
    const payload = b.replies[0] as { embeds: Array<{ toJSON(): { footer?: { text: string } } }> };
    expect(payload.embeds[0].toJSON().footer?.text).toBe('Page 2/2');
    // Matches the hatch:eggs precedent: the page flip re-uploads the banner, so the
    // previous page's copy must be cleared or the message keeps both.
    expect((b.replies[0] as { attachments?: unknown[] }).attachments).toEqual([]);
  });
  it('rejects another user\'s click', async () => {
    const b = fakeButton({ customId: 'park:dinos:u1:2', user: 'u2', guild: 'g1' });
    await parkModule.components[0].execute(ctx, b.asInteraction() as never);
    expect((b.replies[0] as { content: string }).content).toContain('Not your');
  });
});

describe('park visits', () => {
  it('/park view user:<other> shows the shared showcase with no Collect button', async () => {
    getOrCreateUser(ctx, 'other', 'Other');
    const parkCmd = parkModule.commands.find((c) => c.data.name === 'park')!;
    ctx.db.insert(schema.parkTourShares).values({ guildId: 'g', userId: 'other', grantId: shareId() }).run();
    const i = fakeCommand({ name: 'park', sub: 'view', user: 'u1', guild: 'g', options: { user: 'other' } });
    await parkCmd.execute(ctx, i.asChatInput());
    const payload = i.replies[0] as { embeds: unknown[]; components?: unknown[] };
    expect(payload.embeds).toHaveLength(1);
    // Was `expect(payload.components).toBeUndefined()`. A Next park button now lives here
    // (same reasoning as tests/park-view-image.test.ts), so the assertion moves to the
    // property it was actually protecting: this message must never carry park:collect,
    // which has no user id in its customId.
    expect(JSON.stringify(payload)).not.toContain('park:collect');
  });
});

describe('diet mismatch confirm', () => {
  it('throws DietMismatchError for a wrong-diet assignment unless allowMismatch', () => {
    const lot = buildLot(ctx, 'u1', 'carnivore_paddock');
    const d = addDino();                                       // triceratops, herbivore
    expect(() => assignDino(ctx, 'u1', d.id, lot.id)).toThrow(DietMismatchError);
    assignDino(ctx, 'u1', d.id, lot.id, { allowMismatch: true });
    expect(ctx.db.select().from(schema.dinos).where(eq(schema.dinos.id, d.id)).get()!.lotId).toBe(lot.id);
  });
  it('matched-diet assignment is unaffected', () => {
    const lot = buildLot(ctx, 'u1', 'herbivore_paddock');
    expect(() => assignDino(ctx, 'u1', addDino().id, lot.id)).not.toThrow();
  });
  it('listDinos flags mismatched dinos', () => {
    const lot = buildLot(ctx, 'u1', 'carnivore_paddock');
    const d = addDino();
    assignDino(ctx, 'u1', d.id, lot.id, { allowMismatch: true });
    const row = listDinos(ctx, 'u1').find((x) => x.dino.id === d.id)!;
    expect(row.mismatch).toBe(true);
  });
  async function warning(id: number, lot: number) {
    const cmd = fakeCommand({ name: 'dino', sub: 'assign', user: 'u1', guild: 'g', options: { dino: id, lot } });
    await routeInteraction(ctx, testRegistry, cmd.asInteraction());
    expect(cmd.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    const card = JSON.parse(JSON.stringify(cmd.replies[0]));
    expect(card.content).toContain('herbivore');
    expect(card.content).toContain(`lot #${lot} · Carnivore Paddock`);
    const [yes, no] = card.components[0].components.map((b: { custom_id: string }) => b.custom_id);
    return { yes, no, content: card.content };
  }
  const read = (id: number) => ctx.db.select().from(schema.dinos).where(eq(schema.dinos.id, id)).get();
  const writes = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
  async function answer(customId: string, user = 'u1', ephemeral = true, fail = false) {
    const button = fakeButton({ customId, user, guild: 'g', ephemeral });
    const interaction = button.asInteraction();
    if (!interaction.isButton()) throw new Error('expected button');
    if (fail) vi.spyOn(interaction, 'update').mockRejectedValue(new Error('lost update'));
    await routeInteraction(ctx, testRegistry, interaction, dailyRouterHooks);
    return button;
  }

  it('shows names privately and restores an outstanding warning after a restart', async () => {
    const lot = buildLot(ctx, 'u1', 'carnivore_paddock');
    const d = addDino();
    renameDino(ctx, 'u1', d.id, 'Fern');
    const { yes, no, content } = await warning(d.id, lot.id);
    expect(content).toContain('Fern (Triceratops)');
    expect(read(d.id)?.lotId).toBeNull();
    const copy = ctx.db.$client.serialize();
    ctx.db.$client.close();
    ctx = makeCtx({ db: drizzle(new Database(copy), { schema }) });
    const b = await answer(yes);
    expect(b.replyKinds).toEqual(['update']);
    expect(replyText(b.replies[0])).toContain('Fern (Triceratops)');
    expect(replyText(b.replies[0])).toContain('comfort halved');
    expect(read(d.id)).toMatchObject({ lotId: lot.id, pendingAssignment: null });
    const before = writes();
    for (const stale of [yes, no]) expect(replyText((await answer(stale)).replies[0])).toContain('/dino assign');
    expect(writes()).toBe(before);
  });

  it('keeps a cancellation final when delivery fails and the other answer arrives late', async () => {
    const lot = buildLot(ctx, 'u1', 'carnivore_paddock');
    const d = addDino();
    const { yes, no } = await warning(d.id, lot.id);
    const [cancelled, delayed] = await Promise.all([answer(no, 'u1', true, true), answer(yes)]);
    expect(cancelled.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: 'Assignment cancelled.' });
    expect(replyText(delayed.replies[0])).toContain('/dino assign');
    expect(read(d.id)).toMatchObject({ lotId: null, pendingAssignment: null });
  });

  it('refuses foreign, public and legacy confirmations without touching progress or invalidating the owner', async () => {
    const lot = buildLot(ctx, 'u1', 'carnivore_paddock');
    const d = addDino();
    const { yes } = await warning(d.id, lot.id);
    getOrCreateUser(ctx, 'u2', 'Other');
    ctx.config.modules.daily = true;
    const before = writes();
    for (const b of [await answer(yes, 'u2'), await answer(yes, 'u1', false),
      await answer(`park:assignyes:u1:${d.id}:${lot.id}`), await answer('park:assignno:u1')]) {
      expect(b.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
      expect(JSON.stringify(b.replies)).not.toContain('Triceratops');
    }
    expect(writes()).toBe(before);
    const b = await answer(yes, 'u1', true, true);
    expect(b.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('Triceratops') });
    expect(read(d.id)?.lotId).toBe(lot.id);
  });

  it.each(['new warning', 'move', 'round trip', 'rename', 'expiry', 'reset'])(
    'rejects a warning after %s even when the current lot looks the same', async change => {
      const good = buildLot(ctx, 'u1', 'herbivore_paddock');
      const bad = buildLot(ctx, 'u1', 'carnivore_paddock');
      const d = addDino();
      const { yes, no } = await warning(d.id, bad.id);
      if (change === 'move' || change === 'round trip') assignDino(ctx, 'u1', d.id, good.id);
      if (change === 'round trip') unassignDino(ctx, 'u1', d.id);
      if (change === 'rename') renameDino(ctx, 'u1', d.id, 'Maple');
      if (change === 'expiry') ctx.setNow(600_000);
      if (change === 'reset') adminReset(ctx, 'u1');
      const fresh = change === 'new warning' ? await warning(d.id, bad.id) : undefined;
      ctx.config.modules.daily = true;
      const before = writes();
      for (const id of [no, yes]) expect(replyText((await answer(id)).replies[0])).toContain('/dino assign');
      expect(writes()).toBe(before);
      if (fresh) {
        await answer(fresh.yes);
        expect(read(d.id)?.lotId).toBe(bad.id);
      }
    });

  it('keeps a newly elapsed escape when confirmation reaches its exact instant', async () => {
    const good = buildLot(ctx, 'u1', 'herbivore_paddock');
    const bad = buildLot(ctx, 'u1', 'carnivore_paddock');
    const d = addDino();
    assignDino(ctx, 'u1', d.id, good.id);
    const at = escapeAt(toClockDinos(ctx, 'u1').clockDinos[0])!;
    ctx.setNow(at - 1);
    const { yes } = await warning(d.id, bad.id);
    ctx.setNow(at);
    expect(replyText((await answer(yes)).replies[0])).toContain('escaped');
    expect(read(d.id)).toMatchObject({ escapedAt: at, lotId: good.id, pendingAssignment: null });
  });

  it('checks storage under the writer even if a newer move committed after first-home settlement', async () => {
    const first = buildLot(ctx, 'u1', 'herbivore_paddock');
    const newer = buildLot(ctx, 'u1', 'herbivore_paddock');
    const d = addDino();
    const transaction = ctx.db.transaction.bind(ctx.db);
    vi.spyOn(ctx.db, 'transaction').mockImplementationOnce(transaction).mockImplementationOnce((callback, options) => {
      assignDino(ctx, 'u1', d.id, newer.id);
      return transaction(callback, options);
    });
    const button = fakeButton({ customId: `park:assign:u1:${d.id}:${first.id}`, user: 'u1' });
    await parkModule.components[0].execute(ctx, button.asInteraction() as ButtonInteraction);
    expect(replyText(button.replies[0])).toBe(`Already assigned to lot #${newer.id}.`);
    expect(read(d.id)?.lotId).toBe(newer.id);
  });

  it.each(['transient', 'persistent'])('prepares Daily before a move after a %s preparation failure', async failure => {
    const bad = buildLot(ctx, 'u1', 'carnivore_paddock');
    const d = addDino();
    const { yes } = await warning(d.id, bad.id);
    ctx.config.modules.daily = true;
    ctx.setNow(10);
    const observed: unknown[] = [];
    ctx.db.$client.function('observe_lot', (lot: unknown) => {
      observed.push(lot);
      return failure === 'persistent' || observed.length === 1 ? 1 : 0;
    });
    ctx.db.$client.exec(`CREATE TRIGGER check_before_move BEFORE INSERT ON daily_quests
      WHEN observe_lot((SELECT lot_id FROM dinos WHERE id = ${d.id})) = 1
      BEGIN SELECT RAISE(ABORT, 'synthetic preparation failure'); END`);
    await answer(yes);
    expect(observed.slice(0, 2)).toEqual([null, null]);
    if (failure === 'persistent') {
      expect(read(d.id)?.lotId).toBeNull();
      expect(read(d.id)?.pendingAssignment).not.toBeNull();
      expect(ctx.db.select().from(schema.dailyQuests).all()).toHaveLength(0);
      ctx.db.$client.exec('DROP TRIGGER check_before_move');
      await answer(yes);
    }
    expect(read(d.id)).toMatchObject({ lotId: bad.id, pendingAssignment: null });
    expect(ctx.db.select().from(schema.dailyQuests).all().length).toBeGreaterThan(0);
  });

  it('prepares the successful answer on its action day and never refreshes a reset park', async () => {
    const bad = buildLot(ctx, 'u1', 'carnivore_paddock');
    const d = addDino();
    ctx.setNow(86_399_999);
    const { yes } = await warning(d.id, bad.id);
    ctx.setNow(86_400_000);
    const button = fakeButton({ customId: yes, user: 'u1', ephemeral: true, createdTimestamp: ctx.now() });
    const i = button.asInteraction();
    if (!i.isButton()) throw new Error('expected button');
    const update = i.update.bind(i);
    let observed: number | null | undefined;
    vi.spyOn(i, 'update').mockImplementation(async payload => {
      observed = read(d.id)?.lotId;
      adminReset(ctx, 'u1');
      return update(payload);
    });
    const preDispatch = vi.fn(dailyRouterHooks.preDispatch!);
    const postDispatch = vi.fn(dailyRouterHooks.postDispatch!);
    await routeInteraction(ctx, testRegistry, i, { preDispatch, postDispatch });
    expect(preDispatch).toHaveBeenCalledOnce();
    expect(preDispatch.mock.calls[0][0].now()).toBe(86_400_000);
    expect(observed).toBe(bad.id);
    expect(postDispatch).not.toHaveBeenCalled();
    expect(read(d.id)).toBeUndefined();
  });

  it('cannot use a warning from before an escape and rescue', async () => {
    const good = buildLot(ctx, 'u1', 'herbivore_paddock');
    const bad = buildLot(ctx, 'u1', 'carnivore_paddock');
    const d = addDino();
    assignDino(ctx, 'u1', d.id, good.id);
    const { yes } = await warning(d.id, bad.id);
    ctx.setNow(ctx.now() + 1);
    ctx.db.update(schema.dinos).set({ lastFedAt: -100 * 3_600_000 }).where(eq(schema.dinos.id, d.id)).run();
    expect(settleEscapes(ctx, 'u1')).toContain(d.id);
    rescueDino(ctx, 'u1', d.id);
    expect(replyText((await answer(yes)).replies[0])).toContain('/dino assign');
    expect(read(d.id)?.lotId).toBe(good.id);
  });

  it('consumes a refused move if the destination filled before confirmation', async () => {
    const lot = buildLot(ctx, 'u1', 'carnivore_paddock');
    const d = addDino();
    const { yes } = await warning(d.id, lot.id);
    const other = addDino();
    for (const id of [other.id, addDino().id]) assignDino(ctx, 'u1', id, lot.id, { allowMismatch: true });
    expect(replyText((await answer(yes)).replies[0])).toContain('full');
    unassignDino(ctx, 'u1', other.id);
    expect(replyText((await answer(yes)).replies[0])).toContain('/dino assign');
    expect(read(d.id)?.lotId).toBeNull();
  });

  it('rolls back consumption with a failed housing write so a retry can succeed', async () => {
    const lot = buildLot(ctx, 'u1', 'carnivore_paddock');
    const d = addDino();
    const { yes } = await warning(d.id, lot.id);
    ctx.db.$client.exec("CREATE TRIGGER reject_move BEFORE UPDATE OF lot_id ON dinos BEGIN SELECT RAISE(ABORT, 'synthetic'); END");
    await answer(yes);
    expect(read(d.id)?.lotId).toBeNull();
    expect(read(d.id)?.pendingAssignment).not.toBeNull();
    ctx.db.$client.exec('DROP TRIGGER reject_move');
    await answer(yes);
    expect(read(d.id)?.lotId).toBe(lot.id);
  });
});

describe('/dino unassign and park:collect execute', () => {
  it('/dino unassign execute unassigns through the command layer', async () => {
    const ctx = makeCtx(); getOrCreateUser(ctx, 'u1', 'u1');
    ctx.db.update(schema.users).set({ cash: 1_000_000 }).run();
    const lot = buildLot(ctx, 'u1', 'herbivore_paddock');
    ctx.db.insert(schema.dinos).values({
      userId: 'u1', speciesId: 'triceratops', hunger: 100, lastFedAt: 0, hatchedAt: 0, lotId: lot.id,
    }).run();
    const dino = ctx.db.select().from(schema.dinos).all()[0];
    const cmd = parkModule.commands.find((c) => c.data.name === 'dino')!;
    const i = fakeCommand({ name: 'dino', sub: 'unassign', user: 'u1', options: { dino: dino.id } });
    await cmd.execute(ctx, i.asChatInput());
    expect(i.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    expect(replyText(i.replies[0])).toContain('Unassigned');
    expect(replyText(i.replies[0])).toContain('Triceratops');
    expect(replyText(i.replies[0])).toContain('storage');
    expect(ctx.db.select().from(schema.dinos).all()[0].lotId).toBeNull();
  });
  it('park:collect button replies with the collect banner embed, then the empty branch', async () => {
    const ctx = makeCtx(); getOrCreateUser(ctx, 'u1', 'u1');
    ctx.db.update(schema.users).set({ cash: 1_000_000 }).run();
    const lot = buildLot(ctx, 'u1', 'herbivore_paddock');
    ctx.db.insert(schema.dinos).values({
      userId: 'u1', speciesId: 'triceratops', hunger: 100, lastFedAt: 0, hatchedAt: 0, lotId: lot.id,
    }).run();
    ctx.db.update(schema.users).set({ lastCollectAt: 0 }).run();
    ctx.setNow(2 * 3_600_000);
    const comp = parkModule.components.find((c) => c.prefix === 'park')!;
    const b1 = fakeButton({ customId: 'park:collect', user: 'u1' });
    await comp.execute(ctx, b1.asInteraction() as unknown as ButtonInteraction);
    const first = b1.replies[0] as CollectPayload;
    expect(first.embeds[0].toJSON().description).toContain('Collected');
    // The collect banner IS seeded (on the clicker), and 'u1' hashes to index 0 — index 0
    // is the base file, so these three names read exactly as they did before seeding. That
    // makes them unable to tell a seeded call from an unseeded one, which is why the test
    // below clicks as a different player, where the face does move.
    expect(first.embeds[0].toJSON().image?.url).toBe('attachment://collect.webp');
    expect(first.files!.map((f) => f.name)).toEqual(['collect.webp']);
    expect(first.flags).toBe(MessageFlags.Ephemeral);   // stays private
    const b2 = fakeButton({ customId: 'park:collect', user: 'u1' });
    await comp.execute(ctx, b2.asInteraction() as unknown as ButtonInteraction);
    const second = b2.replies[0] as CollectPayload;
    expect(second.embeds[0].toJSON().description).toContain('Nothing to collect');
    expect(second.files!.map((f) => f.name)).toEqual(['collect.webp']);
  });

  it('park:collect picks the banner face from the clicker, not a constant', async () => {
    // Guards the seed at collectPayload's own call site: every other collect pin in this
    // file uses a user id that resolves to the base file, so deleting the seed argument
    // would leave all of them green. 'u2' is one that actually moves. No park setup at
    // all — collectPayload attaches the banner on the nothing-to-collect branch too, and
    // the handler mints the users row itself.
    const ctx = makeCtx();
    const comp = parkModule.components.find((c) => c.prefix === 'park')!;
    const b = fakeButton({ customId: 'park:collect', user: 'u2' });
    await comp.execute(ctx, b.asInteraction() as unknown as ButtonInteraction);
    const p = b.replies[0] as CollectPayload;
    expect(p.embeds[0].toJSON().image?.url).toBe('attachment://collect-v3.webp');
    expect(p.files!.map((f) => f.name)).toEqual(['collect-v3.webp']);
  });

  // S2 finding: park:collect is the only customId with no owner segment, so the
  // handler never owner-checks it and, unlike every other component handler, never
  // calls getOrCreateUser either. A clicker who has never run any command holds no
  // users row at all, and collectIncome -> pendingIncome -> toClockDinos asserted one
  // existed with a false `.get()!` non-null assertion. Pre-fix this threw
  // "TypeError: Cannot read properties of undefined (reading 'lastCollectAt')" from
  // inside toClockDinos, which the router's generic catch turned into a repeatable,
  // misleading "Something went wrong — nothing was charged" for every click.
  it('a clicker with no users row at all collects cleanly instead of crashing', async () => {
    const ctx = makeCtx();   // nobody has ever run a command — no users row for 'stranger'
    const comp = parkModule.components.find((c) => c.prefix === 'park')!;
    const b = fakeButton({ customId: 'park:collect', user: 'stranger' });
    await comp.execute(ctx, b.asInteraction() as unknown as ButtonInteraction);
    const reply = b.replies[0] as CollectPayload;
    expect(reply.embeds[0].toJSON().description).toContain('Nothing to collect');
    expect(ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'stranger')).get()).toBeDefined();
  });
});
