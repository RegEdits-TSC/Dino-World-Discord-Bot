import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { MessageFlags, type ButtonInteraction } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';
import { InsufficientFundsError } from '../src/core/economy.js';
import { schema } from '../src/core/db/index.js';
import { ModuleRegistry } from '../src/core/modules.js';
import { routeInteraction } from '../src/core/router.js';
import { beginDeletion, resolveDeletion } from '../src/modules/account/service.js';
import { adminReset } from '../src/modules/admin/service.js';
import { runFight } from '../src/modules/battles/service.js';
import { battlesModule } from '../src/modules/battles/index.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import { buildLot, getOrCreateUser } from '../src/modules/park/service.js';
import { fakeButton, fakeCommand, makeCtx, replyText, testRegistry } from './harness.js';

type Game = ReturnType<typeof makeCtx>;
const DAY = 86_400_000;
function seed(ctx: Game, userId = 'keeper') {
  getOrCreateUser(ctx, userId, 'Keeper');
  return ctx.db.insert(schema.dinos).values({
    userId, speciesId: 'tyrannosaurus', battleXp: 3200, lastFedAt: ctx.now(), hatchedAt: ctx.now(),
  }).returning().get().id;
}
function command(dino1: number, issued: number, stage = 'coastal_dig_1', user = 'keeper') {
  return fakeCommand({ name: 'battle', sub: 'fight', user, guild: 'g', createdTimestamp: issued,
    interactionId: `fight-${user}-${issued}`, options: { stage, dino1 } });
}
const button = (customId: string) => fakeButton({ user: 'keeper', guild: 'g', ephemeral: true, customId });
function control(payload: unknown) {
  const frame = payload as { components: Array<{ toJSON(): { components: Array<{ custom_id: string; label: string }> } }> };
  return frame.components[0].toJSON().components[0];
}
const changes = (ctx: Game) => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
const player = (ctx: Game) => ctx.db.select().from(schema.users).get()!;
async function dispatch(ctx: Game, request: ReturnType<typeof command> | ReturnType<typeof button>) {
  await routeInteraction(ctx, testRegistry, request.asInteraction(), dailyRouterHooks);
  return request.replies;
}

describe('campaign request delivery', () => {
  it('retires a paused slash request without preparing rewards or reopening a park', async () => {
    const ctx = makeCtx({ nowMs: 1 });
    const dino = seed(ctx);
    const paused = new ModuleRegistry([battlesModule], { battles: false });
    const preDispatch = vi.fn(), postDispatch = vi.fn();
    for (const user of ['keeper', 'absent']) {
      const request = command(dino, 123, 'coastal_dig_1', user);
      await routeInteraction(ctx, paused, request.asInteraction(), { preDispatch, postDispatch });
      expect(replyText(request.replies[0])).toContain('paused');
    }
    expect(preDispatch).not.toHaveBeenCalled();
    expect(postDispatch).not.toHaveBeenCalled();
    expect(ctx.db.select().from(schema.users).all()).toHaveLength(1);
    expect(replyText((await dispatch(ctx, command(dino, 123)))[0])).toContain('out of date');
    expect(player(ctx).energy).toBe(10);
    expect(await dispatch(ctx, command(dino, 124))).toHaveLength(4);
  });

  it.each(['paused', 'empty'])('cannot replay a refused rematch after %s, but a fresh click works', async mode => {
    const ctx = makeCtx({ nowMs: 1 });
    const dino = seed(ctx);
    const frames = await dispatch(ctx, command(dino, 123));
    const customId = control(frames[3]).custom_id;
    const click = (createdTimestamp: number) => fakeButton({
      user: 'keeper', guild: 'g', ephemeral: true, customId, createdTimestamp,
    });
    if (mode === 'empty') ctx.db.update(schema.users).set({ energy: 0, energyUpdatedAt: 1 }).run();
    const registry = mode === 'paused' ? new ModuleRegistry([battlesModule], { battles: false }) : testRegistry;
    const refused = click(200);
    await routeInteraction(ctx, registry, refused.asInteraction());
    expect(replyText(refused.replies[0])).toContain(mode === 'paused' ? 'paused' : 'Not enough energy');
    ctx.setNow(600_001);
    const before = changes(ctx);
    expect(replyText((await dispatch(ctx, click(200)))[0])).toContain('expired');
    expect(changes(ctx)).toBe(before);
    expect(await dispatch(ctx, click(600_001))).toHaveLength(4);
    expect(ctx.db.select().from(schema.battleProgress).get()!.attempts).toBe(2);
  });

  it('requires a park, keeps refusal private, and still allows opening chapters', async () => {
    const ctx = makeCtx({ nowMs: 100 });
    expect(() => runFight(ctx, 'keeper', 'coastal_dig_1', [1])).toThrow('/park view');
    const [notice] = await dispatch(ctx, command(1, 500));
    expect(notice).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('/park view') });
    expect(player(ctx)).toBeUndefined();
    const chapters = fakeCommand({ name: 'battle', sub: 'chapters', user: 'keeper', guild: 'g' });
    expect((await dispatch(ctx, chapters))[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    expect(player(ctx).discordId).toBe('keeper');
    const dino = seed(ctx);
    expect(dino).toBe(1);
    expect(replyText((await dispatch(ctx, command(dino, 500)))[0])).toContain('out of date');
    expect(player(ctx).energy).toBe(10);
    expect(await dispatch(ctx, command(dino, 501))).toHaveLength(4);
  });

  it('scores once across concurrent delivery, a lost acknowledgement and a SQLite reopen', async () => {
    const ctx = makeCtx({ nowMs: 100 });
    const dino = seed(ctx);
    const first = command(dino, 110);
    vi.spyOn(first.asChatInput(), 'deferReply').mockRejectedValueOnce(new Error('offline'));
    const [saved, duplicate] = await Promise.all([dispatch(ctx, first), dispatch(ctx, command(dino, 110))]);
    expect(replyText(saved[0])).toContain('Fight saved');
    expect(replyText(duplicate[0])).toContain('out of date');
    expect(player(ctx).energy).toBe(9);
    expect(ctx.db.select().from(schema.battleProgress).get()!.attempts).toBe(1);
    const snapshot = ctx.db.$client.serialize();
    ctx.db.$client.close();
    const client = new Database(snapshot);
    try {
      const next = makeCtx({ db: drizzle(client, { schema }), nowMs: 100 + DAY });
      const before = changes(next);
      for (const time of [110, 109, NaN, 0]) {
        const [notice] = await dispatch(next, command(dino, time));
        expect(notice).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('out of date') });
      }
      expect(changes(next)).toBe(before);
      expect(await dispatch(next, command(dino, 111))).toHaveLength(4);
      expect(next.db.select().from(schema.battleProgress).get()!.attempts).toBe(2);
    } finally { client.close(); }
  });

  it('retires a refusal before energy regenerates, independently for each player', async () => {
    const ctx = makeCtx({ nowMs: 1 });
    const dino = seed(ctx);
    ctx.db.update(schema.users).set({ energy: 0, energyUpdatedAt: 1 }).run();
    expect(replyText((await dispatch(ctx, command(dino, 2)))[0])).toContain('Not enough energy');
    ctx.setNow(600_001);
    expect(replyText((await dispatch(ctx, command(dino, 2)))[0])).toContain('out of date');
    expect(ctx.db.select().from(schema.battleProgress).all()).toEqual([]);
    expect(await dispatch(ctx, command(dino, 600_001))).toHaveLength(4);
    const other = seed(ctx, 'other');
    expect(await dispatch(ctx, command(other, 600_002, 'coastal_dig_1', 'other'))).toHaveLength(4);
  });

  it('keeps a clock-rewound reset local to its park', async () => {
    const ctx = makeCtx({ nowMs: 500 });
    seed(ctx);
    ctx.setNow(10);
    adminReset(ctx, 'keeper', 20);
    const replacement = seed(ctx);
    expect(replyText((await dispatch(ctx, command(replacement, 500)))[0])).toContain('out of date');
    const other = seed(ctx, 'other');
    expect(await dispatch(ctx, command(other, 30, 'coastal_dig_1', 'other'))).toHaveLength(4);
  });

  it('preserves the opening boundary when deletion follows a clock rewind', async () => {
    const ctx = makeCtx({ nowMs: 500 });
    getOrCreateUser(ctx, 'keeper', 'Keeper');
    const old = () => command(1, 500);
    expect(replyText((await dispatch(ctx, old()))[0])).toContain('out of date');
    expect(player(ctx).fightThrough).toBeNull();
    const token = beginDeletion(ctx, 'keeper')!;
    ctx.setNow(10);
    expect(resolveDeletion(ctx, 'keeper', token, true, 20)).toBe('deleted');
    expect(seed(ctx)).toBe(1);
    const before = changes(ctx);
    expect(replyText((await dispatch(ctx, old()))[0])).toContain('out of date');
    expect(changes(ctx)).toBe(before);
    expect(player(ctx).energy).toBe(10);
    expect(ctx.db.select().from(schema.battleProgress).all()).toEqual([]);
    expect(await dispatch(ctx, command(1, 501))).toHaveLength(4);
  });

  it.each(['reset', 'delete'])('cannot spend or open a replacement park after %s and clock rollback', async action => {
    const ctx = makeCtx({ nowMs: 1 });
    const dino = seed(ctx);
    await dispatch(ctx, command(dino, 500));
    ctx.setNow(2);
    if (action === 'reset') adminReset(ctx, 'keeper');
    else {
      resolveDeletion(ctx, 'keeper', beginDeletion(ctx, 'keeper')!, true);
      expect(ctx.db.select().from(schema.foodOrderClock).get()!.retiredFightAt).toBe(500);
      await dispatch(ctx, command(dino, 500));
      expect(player(ctx)).toBeUndefined();
    }
    const replacement = seed(ctx);
    const before = changes(ctx);
    expect(replyText((await dispatch(ctx, command(replacement, 500)))[0])).toContain('out of date');
    expect(changes(ctx)).toBe(before);
    expect(player(ctx).energy).toBe(10);
    expect(await dispatch(ctx, command(replacement, 501))).toHaveLength(4);
  });

  it('settles a due escape before refusing an obsolete stage, without spending energy', async () => {
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'keeper', 'Keeper');
    ctx.economy.apply('keeper', { cash: 50_000 }, 'seed', 0);
    const lot = buildLot(ctx, 'keeper', 'herbivore_paddock');
    const d = ctx.db.insert(schema.dinos).values({ userId: 'keeper', lotId: lot.id, speciesId: 'triceratops',
      hunger: 100, lastFedAt: 0, hatchedAt: 0 }).returning().get();
    ctx.setNow(3 * DAY);
    expect(replyText((await dispatch(ctx, command(d.id, ctx.now(), 'retired_stage')))[0])).toContain('Unknown stage');
    expect(ctx.db.select().from(schema.dinos).get()!.escapedAt).not.toBeNull();
    expect(player(ctx).energy).toBe(10);
  });

  it('retires an ordinary wallet refusal but rolls back energy, rewards and attempts', async () => {
    const ctx = makeCtx({ nowMs: 1 });
    const dino = seed(ctx);
    const before = player(ctx);
    const apply = vi.spyOn(ctx.economy, 'apply').mockImplementationOnce(() => {
      throw new InsufficientFundsError('cash', 1, 0);
    });
    expect(replyText((await dispatch(ctx, command(dino, 2)))[0])).toContain('Not enough resources');
    expect(apply).toHaveBeenCalledOnce();
    expect(player(ctx)).toMatchObject({ fightThrough: 2, energy: before.energy, cash: before.cash, shards: before.shards });
    expect(ctx.db.select().from(schema.battleProgress).all()).toEqual([]);
    expect(ctx.db.select().from(schema.txLog).all()).toEqual([]);
    expect(ctx.db.select().from(schema.dinos).get()!.battleXp).toBe(3200);
    expect(replyText((await dispatch(ctx, command(dino, 2)))[0])).toContain('out of date');
    expect(apply).toHaveBeenCalledOnce();
  });

  it('rolls back the command cutoff with a failed combat transaction', async () => {
    const ctx = makeCtx({ nowMs: 1 });
    const dino = seed(ctx);
    ctx.db.$client.exec("CREATE TRIGGER fail_fight BEFORE INSERT ON battle_progress BEGIN SELECT RAISE(ABORT, 'fixture failure'); END");
    const run = () => battlesModule.commands[0].execute(ctx, command(dino, 123).asChatInput());
    await expect(run()).rejects.toThrow('fixture failure');
    expect(player(ctx)).toMatchObject({ fightThrough: null, energy: 10 });
    ctx.db.$client.exec('DROP TRIGGER fail_fight');
    await run();
    expect(player(ctx)).toMatchObject({ fightThrough: 123, energy: 9 });
  });
});

async function stageFour(day: number) {
  const ctx = makeCtx({ nowMs: day * DAY });
  const dino = seed(ctx);
  for (let n = 1; n <= 3; n++) {
    ctx.db.insert(schema.battleProgress).values({ userId: 'keeper', stageId: `coastal_dig_${n}`,
      stars: 3, firstClearedAt: ctx.now(), attempts: 1 }).run();
  }
  const frames = await dispatch(ctx, command(dino, ctx.now() + 10, 'coastal_dig_4'));
  return { ctx, dino, card: control(frames[3]) };
}

describe('rematch prices', () => {
  it('waits for one new confirmation after Blood Moon ends, without touching progress for the quote', async () => {
    const { ctx, card } = await stageFour(13);
    expect(card.label).toContain('⚡1');
    ctx.setNow(14 * DAY);
    const before = changes(ctx);
    const quote = button(card.custom_id);
    const [notice] = await dispatch(ctx, quote);
    expect(quote.replyKinds).toEqual(['update']);
    expect(replyText(notice)).toContain('No energy spent');
    const fresh = control(notice);
    expect(fresh.label).toContain('⚡2');
    expect(fresh.custom_id).not.toEqual(card.custom_id);
    expect(replyText((await dispatch(ctx, button(card.custom_id)))[0])).toContain('expired');
    expect(changes(ctx)).toBe(before);
    const [paid, replay] = await Promise.all([dispatch(ctx, button(fresh.custom_id)), dispatch(ctx, button(fresh.custom_id))]);
    expect(paid[0]).toMatchObject({ content: null });
    expect(control(paid[3]).label).toContain('⚡2');
    expect(replyText(replay[0])).toContain('expired');
    expect(player(ctx).energy).toBe(8);
    expect(ctx.db.select().from(schema.battleProgress).all().at(-1)!.attempts).toBe(2);
  });

  it('checks the latest squad and current price again before confirming', async () => {
    const { ctx, dino, card } = await stageFour(13);
    ctx.setNow(14 * DAY);
    const confirm = control((await dispatch(ctx, button(card.custom_id)))[0]);
    ctx.setNow(13 * DAY);
    const discounted = await dispatch(ctx, button(confirm.custom_id));
    expect(control(discounted[3]).label).toContain('⚡1');
    expect(player(ctx).energy).toBe(8);
    ctx.setNow(14 * DAY);
    const second = control((await dispatch(ctx, button(control(discounted[3]).custom_id)))[0]);
    await dispatch(ctx, command(dino, ctx.now(), 'coastal_dig_4'));
    const before = changes(ctx);
    expect(replyText((await dispatch(ctx, button(second.custom_id)))[0])).toContain('expired');
    expect(changes(ctx)).toBe(before);
  });

  it('applies a new discount without requiring a second click', async () => {
    const { ctx, card } = await stageFour(0);
    expect(card.label).toContain('⚡2');
    ctx.setNow(7 * DAY);
    const next = await dispatch(ctx, button(card.custom_id));
    expect(control(next[3]).label).toContain('⚡1');
    expect(player(ctx).energy).toBe(9);
  });

  it('leaves energy alone and refuses the original button after uncertain quote delivery', async () => {
    const { ctx, card } = await stageFour(13);
    ctx.setNow(14 * DAY);
    const quote = button(card.custom_id);
    vi.spyOn(quote.asInteraction() as ButtonInteraction, 'update').mockRejectedValueOnce(new Error('offline'));
    const before = changes(ctx);
    const [notice] = await dispatch(ctx, quote);
    expect(notice).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('No energy spent') });
    expect(replyText((await dispatch(ctx, button(card.custom_id)))[0])).toContain('expired');
    expect(changes(ctx)).toBe(before);
  });
});
