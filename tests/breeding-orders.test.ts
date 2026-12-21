import { describe, expect, it, vi } from 'vitest';
import { MessageFlags } from 'discord.js';
import { eq } from 'drizzle-orm';
import { fakeButton, fakeCommand, makeCtx, replyText, testRegistry } from './harness.js';
import { schema } from '../src/core/db/index.js';
import { routeInteraction } from '../src/core/router.js';
import { dayKeyUTC } from '../src/core/clock.js';
import { QUESTS } from '../src/data/quests.js';
import { protectPausedHubVisit, questProgress } from '../src/modules/daily/service.js';
import { SEASON_DAYS } from '../src/core/world.js';
import { rollSeason, seasonPoints } from '../src/modules/daily/season.js';
import { readStat, track } from '../src/core/stats.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import { buildLot, getOrCreateUser } from '../src/modules/park/service.js';
import { adminReset, RESET_MARKER_REASON } from '../src/modules/admin/service.js';

function setup() {
  const ctx = makeCtx({ nowMs: 1000 });
  ctx.config.modules.daily = true;
  getOrCreateUser(ctx, 'keeper', 'Park');
  ctx.economy.apply('keeper', { cash: 500000 }, 'seed', 0);
  buildLot(ctx, 'keeper', 'gene_lab');
  const lot = buildLot(ctx, 'keeper', 'herbivore_paddock');
  const [a, b] = ['triceratops', 'gallimimus'].map((speciesId, i) =>
    ctx.db.insert(schema.dinos).values({ speciesId, userId: 'keeper', lotId: lot.id,
      lastFedAt: 0, hatchedAt: 0, traits: [i ? 'fleet' : 'hardy'] }).returning().get());
  const run = (i: ReturnType<typeof fakeCommand> | ReturnType<typeof fakeButton>, game = ctx) =>
    routeInteraction(game, testRegistry, i.asInteraction(), dailyRouterHooks);
  const command = async (sub: string) => {
    const i = fakeCommand({ name: 'breed', sub, user: 'keeper', guild: 'g',
      options: sub === 'start' ? { 'parent-a': a.id, 'parent-b': b.id } : {} });
    await run(i);
    return i.replies[0];
  };
  const preview = async () => {
    const card = await command('start') as { components: { toJSON(): { components: { custom_id: string }[] } }[] };
    return { card, customId: card.components[0].toJSON().components[0].custom_id };
  };
  const click = (customId: string, messageId = 'pair-1', ephemeral = true) =>
    fakeButton({ customId, messageId, user: 'keeper', guild: 'g', ephemeral });
  const balance = () => ctx.db.select().from(schema.users).get()!.cash;
  return { ctx, a, b, run, command, preview, click, balance };
}

describe('private pairing orders', () => {
  it('preserves starter food on an invalid first preview', async () => {
    const ctx = makeCtx({ nowMs: 1000 });
    const first = fakeCommand({ name: 'breed', user: 'new', sub: 'start',
      options: { 'parent-a': 10, 'parent-b': 20 } });
    await routeInteraction(ctx, testRegistry, first.asInteraction(), dailyRouterHooks);
    expect(first.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    expect(ctx.db.select().from(schema.users).get()?.discordId).toBe('new');
    expect(ctx.db.select().from(schema.foodInventory).orderBy(schema.foodInventory.foodId).all())
      .toMatchObject([{ foodId: 'ferns', qty: 10 }, { foodId: 'fish', qty: 10 }]);
  });

  it.each([true, false])('waits for the issued quest day to charge with Daily enabled = %s', async enabled => {
    const { ctx, preview, run, click, balance } = setup();
    const tomorrow = 86_400_000;
    ctx.db.update(schema.dinos).set({ lastFedAt: tomorrow - 1000 }).run();
    ctx.setNow(tomorrow - 100);
    const { customId } = await preview();
    const cash = balance();
    ctx.db.insert(schema.dailyQuests).values({ userId: 'keeper', slot: 0, dayKey: dayKeyUTC(tomorrow),
      questId: 'breed_start', issuedDefinition: QUESTS.find(q => q.id === 'breed_start')!, baseline: 0, target: 1 }).run();
    ctx.config.modules.daily = enabled;
    const early = click(customId);
    await routeInteraction(ctx, testRegistry, early.asInteraction(), enabled ? dailyRouterHooks : undefined);
    expect(balance()).toBe(cash);
    expect(replyText(early.replies[0])).toContain('clock');
    ctx.setNow(tomorrow);
    ctx.config.modules.daily = true;
    expect(questProgress(ctx, 'keeper')[0].progress).toBe(0);
    await run(click(customId));
    expect(balance()).toBe(cash - 200);
    expect(questProgress(ctx, 'keeper')[0].progress).toBe(1);
  });

  it('waits for a later Hub visit even when no quests were drawn there', async () => {
    const { ctx, preview, click, balance } = setup();
    const tomorrow = 86_400_000;
    ctx.db.update(schema.dinos).set({ lastFedAt: tomorrow - 1000 }).run();
    ctx.setNow(tomorrow - 1);
    const { customId } = await preview();
    const cash = balance();
    Object.assign(ctx.config.modules, { daily: false, hub: true });
    protectPausedHubVisit(ctx, 'keeper', tomorrow);
    expect(ctx.db.select().from(schema.dailyQuests).all().filter(q => q.dayKey === dayKeyUTC(tomorrow)))
      .toMatchObject([{ slot: -2 }]);
    const early = click(customId);
    await routeInteraction(ctx, testRegistry, early.asInteraction());
    expect(replyText(early.replies[0])).toContain('latest park activity');
    expect(balance()).toBe(cash);
    ctx.setNow(tomorrow);
    await routeInteraction(ctx, testRegistry, click(customId).asInteraction());
    expect(balance()).toBe(cash - 200);
  });

  it('keeps the parents, timer and egg private on each command', async () => {
    const { ctx, preview, command, run, click } = setup();
    const { card, customId } = await preview();
    expect(card).toMatchObject({ flags: MessageFlags.Ephemeral });
    expect(JSON.stringify(card)).toContain('Hardy');
    await run(click(customId));
    expect(await command('status')).toMatchObject({ flags: MessageFlags.Ephemeral });
    ctx.setNow(1_801_001);
    expect(await command('claim')).toMatchObject({ flags: MessageFlags.Ephemeral });
    expect(ctx.db.select().from(schema.eggs).all()).toHaveLength(1);
  });

  it('answers a channel reminder privately without changing the public message', async () => {
    const { ctx, preview, run, click } = setup();
    await run(click((await preview()).customId));
    const row = ctx.db.select().from(schema.breedings).get()!;
    ctx.setNow(row.readyAt);
    const claim = click(`breed:claim:${row.id}`, 'notice', false);
    await run(claim);
    expect(claim.replyKinds).toEqual(['reply']);
    expect(claim.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    expect(ctx.db.select().from(schema.eggs).all()).toHaveLength(1);
  });

  it('survives a dropped edit, claim, cooldown and restart without buying a second pairing', async () => {
    const { ctx, preview, command, run, click, balance } = setup();
    const { customId } = await preview();
    const cash = balance();
    const first = click(customId);
    Object.assign(first.asInteraction(), { update: async () => { throw new Error('synthetic failure'); } });
    await run(first);
    expect(balance()).toBe(cash - 200);
    expect(first.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    ctx.setNow(1_801_001);
    await command('claim');
    ctx.setNow(7_201_001);
    const restart = makeCtx({ db: ctx.db, nowMs: ctx.now(), rng: vi.fn(() => 0) });
    restart.config.modules.daily = true;
    const changes = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
    const before = changes();
    const repeat = click(customId);
    await run(repeat, restart);
    expect(balance()).toBe(cash - 200);
    expect(replyText(repeat.replies[0])).toContain('No additional charge');
    expect(changes()).toBe(before);
    expect(readStat(ctx, 'keeper', 'breedings_started')).toBe(1);
    expect(ctx.db.select().from(schema.timers).all().filter(t => t.kind === 'breeding_ready')).toHaveLength(1);
    await run(click((await preview()).customId, 'pair-2'));
    expect(balance()).toBe(cash - 400);
  });

  it('commits one pairing under concurrent clicks and allows a retry after timer rollback', async () => {
    const { ctx, preview, run, click, balance } = setup();
    const { customId } = await preview();
    const before = balance();
    ctx.db.$client.exec(`CREATE TRIGGER fail_timer BEFORE INSERT ON timers
      WHEN NEW.kind = 'breeding_ready' BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END`);
    await run(click(customId));
    expect(balance()).toBe(before);
    expect(ctx.db.select().from(schema.breedings).all()).toHaveLength(0);
    expect(readStat(ctx, 'keeper', 'breedings_started')).toBe(0);
    ctx.db.$client.exec('DROP TRIGGER fail_timer');
    await Promise.all([run(click(customId)), run(click(customId))]);
    expect(balance()).toBe(before - 200);
    expect(ctx.db.select().from(schema.breedings).all()).toHaveLength(1);
    expect(readStat(ctx, 'keeper', 'breedings_started')).toBe(1);
  });

  it('expires an otherwise identical quote across the park reset boundary', async () => {
    const { ctx, preview, run, click, balance } = setup();
    const { customId } = await preview();
    const before = balance();
    ctx.db.insert(schema.txLog).values({ userId: 'keeper', cashDelta: 0, shardsDelta: 0,
      reason: RESET_MARKER_REASON, createdAt: ctx.now() }).run();
    const old = click(customId);
    await run(old);
    expect(replyText(old.replies[0])).toContain('out of date');
    expect(balance()).toBe(before);
    await run(click((await preview()).customId, 'new'));
    expect(balance()).toBe(before - 200);
  });

  it('credits the old season when the slash claim starts just before rollover', async () => {
    const { ctx, preview, run, click, command } = setup();
    await run(click((await preview()).customId));
    const end = 691 * SEASON_DAYS * 86_400_000;
    ctx.setNow(end - 1);
    rollSeason(ctx, 'keeper');
    track(ctx, 'keeper', 'expeditions_claimed', 50);
    track(ctx, 'keeper', 'battles_fought', 1000);
    track(ctx, 'keeper', 'eggs_hatched', 75);
    track(ctx, 'keeper', 'dinos_fed', 210);
    expect(seasonPoints(ctx, 'keeper')).toBe(795);
    ctx.now = vi.fn(() => end).mockReturnValueOnce(end - 1);
    await command('claim');
    expect(ctx.db.select().from(schema.eggs).get()?.obtainedAt).toBe(end - 1);
    const earned = ctx.db.select().from(schema.seasonProgress)
      .where(eq(schema.seasonProgress.seasonIndex, 690)).get();
    expect(earned?.badgeAt).toBe(end - 1);
    expect(seasonPoints(ctx, 'keeper')).toBe(0);
  });

  it('refuses retired public, modified and pre-reset confirmations', async () => {
    const { ctx, a, b, preview, run, click, balance } = setup();
    const { customId } = await preview();
    const before = balance();
    await run(click(`breed:confirm:${a.id}:${b.id}`, 'legacy', false));
    await run(click(customId, 'public', false));
    ctx.db.update(schema.dinos).set({ traits: ['fertile'] }).where(eq(schema.dinos.id, a.id)).run();
    await run(click(customId));
    expect(balance()).toBe(before);
    adminReset(ctx, 'keeper');
    const after = balance();
    await run(click(customId));
    expect(balance()).toBe(after);
    expect(ctx.db.select().from(schema.breedings).all()).toHaveLength(0);
  });

  it('rolls back the fee, locks and timer if recording the paid message fails', async () => {
    const { ctx, preview, run, click, balance } = setup();
    const { customId } = await preview();
    const cash = balance();
    ctx.db.$client.exec(`CREATE TRIGGER fail_pair BEFORE UPDATE OF purchase_message_id ON tx_log
      WHEN NEW.purchase_message_id LIKE 'breed:%' BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END`);
    await run(click(customId));
    expect(balance()).toBe(cash);
    expect(ctx.db.select().from(schema.breedings).all()).toHaveLength(0);
    expect(readStat(ctx, 'keeper', 'breedings_started')).toBe(0);
    expect(ctx.db.select().from(schema.timers).all().filter(t => t.kind === 'breeding_ready')).toHaveLength(0);
  });
});
