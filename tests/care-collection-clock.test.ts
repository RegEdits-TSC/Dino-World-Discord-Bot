import { parkControlKey } from '../src/modules/park/control-key.js';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { fakeButton, fakeCommand, makeCtx, testRegistry } from './harness.js';
import { DAY_MS, dayKeyUTC } from '../src/core/clock.js';
import { schema } from '../src/core/db/index.js';
import { routeInteraction } from '../src/core/router.js';
import { readStat, track } from '../src/core/stats.js';
import { dayIndex } from '../src/core/world.js';
import { feedAll, feedCostFor, feedDino } from '../src/modules/care/service.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import { currentRow, rollSeason, seasonPoints } from '../src/modules/daily/season.js';
import { protectPausedHubVisit, questProgress, rollDailyQuests } from '../src/modules/daily/service.js';
import { recomputeRating } from '../src/modules/park/rating.js';
import { buildLot, collectIncome, getOrCreateUser } from '../src/modules/park/service.js';

const owner = 'p';
const hour = 3_600_000;
const boundary = 700 * 30 * DAY_MS;
const midnight = boundary + DAY_MS;

function setup(day = midnight) {
  const ctx = makeCtx({ nowMs: day - DAY_MS });
  Object.assign(ctx.config.modules, { daily: true, care: true, park: true, shop: true });
  ctx.db.update(schema.keeperRelease).set({ firstSeason: 700 }).run();
  getOrCreateUser(ctx, owner, 'Park');
  ctx.economy.apply(owner, { cash: 100_000 }, 'seed', ctx.now());
  const lot = buildLot(ctx, owner, 'herbivore_paddock');
  const addDino = () => ctx.db.insert(schema.dinos).values({
    userId: owner, lotId: lot.id, speciesId: 'triceratops',
    lastFedAt: day - 6 * hour, hatchedAt: day - DAY_MS,
  }).returning().get().id;
  const dino = addDino();
  ctx.db.update(schema.users).set({ pendingParkCash: 500, incomeSettledAt: day - 5000, lastCollectAt: day - 5000 }).run();
  ctx.setNow(day);
  rollSeason(ctx, owner);
  rollDailyQuests(ctx, owner);
  const park = () => ctx.db.select().from(schema.users).where(eq(schema.users.discordId, owner)).get()!;
  const board = () => Object.fromEntries(questProgress(ctx, owner).map(q => [q.def.stat, q.progress]));
  const stats = () => (['income_collected', 'income_collections', 'dinos_fed', 'collection_season_credits'] as const)
    .map(stat => readStat(ctx, owner, stat));
  return { ctx, dino, addDino, park, board, stats };
}

describe('feeding and collection before a retained quest date', () => {
  it('keeps both actions playable through Discord and credits only new activity after recovery', async () => {
    const { ctx, dino, park, stats, board } = setup();
    const before = park().cash;
    const food = ctx.economy.getFoodInventory(owner).ferns ?? 0;
    const initial = { income_collected: 0, income_collections: 0, dinos_fed: 0 };
    expect(board()).toEqual(initial);
    ctx.setNow(midnight - 1);
    const who = { user: owner, guild: 'g', createdTimestamp: ctx.now() };
    const collect = fakeButton({ ...who, customId: `park:collect:${owner}:${parkControlKey(ctx, owner)}`, ephemeral: true });
    const feed = fakeCommand({ ...who, name: 'feed', sub: 'one', options: { dino, food: 'ferns' } });
    for (const i of [collect, feed]) await routeInteraction(ctx, testRegistry, i.asInteraction(), dailyRouterHooks);
    expect(park().cash).toBe(before + 500);
    expect(ctx.economy.getFoodInventory(owner).ferns).toBe(food - feedCostFor('common', [], midnight - 1));
    expect(ctx.db.select().from(schema.dinos).get()?.lastFedAt).toBe(midnight - 1);
    expect(stats()).toEqual([500, 1, 1, 0]);
    expect(park().lastCollectionCreditDay).toBeNull();
    ctx.setNow(midnight);
    expect(board()).toEqual(initial);
    expect(seasonPoints(ctx, owner)).toBe(0);
    expect(currentRow(ctx, owner)).toMatchObject({ keeperDays: 0, keeperActions: 0, badgeAt: null });
    expect(collectIncome(ctx, owner).amount).toBe(0);
    expect(park().lastCollectionCreditDay).toBeNull();
    ctx.setNow(midnight + 3 * hour);
    const first = collectIncome(ctx, owner).amount;
    expect(first).toBeGreaterThan(0);
    expect(park().lastCollectionCreditDay).toBe(dayIndex(midnight));
    expect(seasonPoints(ctx, owner)).toBe(1);
    feedDino(ctx, owner, dino, 'ferns');
    expect(currentRow(ctx, owner)?.keeperDays).toBe(1);
    ctx.setNow(midnight + 4 * hour);
    const second = collectIncome(ctx, owner).amount;
    expect(second).toBeGreaterThan(0);
    expect(board()).toEqual({ income_collected: first + second, income_collections: 2, dinos_fed: 1 });
    expect(stats()).toEqual([500 + first + second, 3, 2, 1]);
    expect(seasonPoints(ctx, owner)).toBe(1);
  });

  it.each([true, false])('keeps earned progress across a bulk meal and payout with Daily enabled = %s', enabled => {
    const { ctx, addDino, board, stats, park } = setup();
    addDino();
    track(ctx, owner, 'dinos_fed', 2);
    ctx.db.update(schema.seasonProgress).set({ keeperDays: 17 }).run();
    const before = board();
    ctx.config.modules.daily = enabled;
    ctx.setNow(midnight - 1);
    expect(feedAll(ctx, owner).fed).toHaveLength(2);
    expect(collectIncome(ctx, owner).amount).toBe(500);
    ctx.config.modules.daily = true;
    ctx.setNow(midnight);
    expect(stats()).toEqual([500, 1, 4, 0]);
    expect(park().lastCollectionCreditDay).toBeNull();
    expect(board()).toEqual(before);
    expect(seasonPoints(ctx, owner)).toBe(0);
    expect(currentRow(ctx, owner)).toMatchObject({ keeperDays: 17, keeperActions: 0, badgeAt: null });
  });

  it('preserves the saved collection date and board when the clock crosses seasons', () => {
    const { ctx, board, park, stats, dino } = setup(boundary);
    const before = board();
    const saved = dayIndex(boundary) - 2;
    ctx.db.update(schema.users).set({ lastCollectionCreditDay: saved }).run();
    ctx.setNow(boundary - 1);
    expect(collectIncome(ctx, owner).amount).toBe(500);
    feedDino(ctx, owner, dino, 'ferns');
    expect(park().lastCollectionCreditDay).toBe(saved);
    expect(stats()).toEqual([500, 1, 1, 0]);
    ctx.setNow(boundary);
    expect(board()).toEqual(before);
    expect(seasonPoints(ctx, owner)).toBe(0);
  });

  it('rolls back both the pending money and the meal if the protected board cannot be updated', () => {
    const { ctx, dino, park, stats } = setup();
    ctx.setNow(midnight - 1);
    const before = park();
    const stock = ctx.economy.getFoodInventory(owner);
    ctx.db.$client.exec(`CREATE TRIGGER reject_offset BEFORE UPDATE OF baseline ON daily_quests
      BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END`);
    expect(() => collectIncome(ctx, owner)).toThrow('synthetic failure');
    expect(() => feedDino(ctx, owner, dino, 'ferns')).toThrow('synthetic failure');
    expect(park()).toEqual(before);
    expect(ctx.economy.getFoodInventory(owner)).toEqual(stock);
    expect(ctx.db.select().from(schema.dinos).get()?.lastFedAt).toBe(midnight - 6 * hour);
    expect(stats()).toEqual([0, 0, 0, 0]);
  });

  it('keeps the pre-meal head start when a premium top-up raises the park rating', () => {
    const { ctx, dino, park } = setup();
    // The draw committed, but season initialization was interrupted.
    ctx.db.delete(schema.seasonProgress).run();
    ctx.setNow(midnight - 1);
    ctx.db.update(schema.dinos).set({ speciesId: 'stegosaurus', hunger: 96, lastFedAt: ctx.now() }).run();
    ctx.economy.apply(owner, { foods: { royal_greens: 10 } }, 'seed', ctx.now());
    expect(recomputeRating(ctx, owner).highWater).toBe(193);
    expect(feedDino(ctx, owner, dino, 'royal_greens').topUp).toBe(true);
    expect(park().ratingHighWater).toBe(200);
    expect(readStat(ctx, owner, 'dinos_fed')).toBe(0);
    ctx.setNow(midnight);
    rollSeason(ctx, owner);
    expect(currentRow(ctx, owner)?.headStart).toBe(7);
    expect(seasonPoints(ctx, owner)).toBe(7);
  });

  it.each([true, false])('does not open a season for a later Hub visit alone with Daily enabled = %s', enabled => {
    const { ctx, park, dino, stats } = setup();
    ctx.db.delete(schema.seasonProgress).run();
    ctx.db.delete(schema.dailyQuests).run();
    Object.assign(ctx.config.modules, { daily: false, hub: true });
    protectPausedHubVisit(ctx, owner, midnight);
    expect(ctx.db.select().from(schema.dailyQuests).all()).toMatchObject([{ slot: -2 }]);
    ctx.config.modules.daily = enabled;
    ctx.setNow(midnight - 1);
    expect(collectIncome(ctx, owner).amount).toBe(500);
    feedDino(ctx, owner, dino, 'ferns');
    expect(stats()).toEqual([500, 1, 1, 0]);
    expect(park().lastCollectionCreditDay).toBeNull();
    expect(ctx.db.select().from(schema.seasonProgress).all()).toHaveLength(0);
  });

  it('keeps a returning park’s prior season alone when the router sees only a later Hub date', async () => {
    const { ctx, park, dino, stats } = setup();
    ctx.db.delete(schema.seasonProgress).run();
    ctx.db.delete(schema.dailyQuests).run();
    ctx.setNow(boundary - 1);
    rollSeason(ctx, owner);
    Object.assign(ctx.config.modules, { daily: false, hub: true });
    ctx.setNow(midnight);
    protectPausedHubVisit(ctx, owner, midnight);
    ctx.config.modules.daily = true;
    ctx.setNow(midnight - 1);
    const who = { user: owner, guild: 'g', createdTimestamp: ctx.now() };
    const collect = fakeButton({ ...who, customId: `park:collect:${owner}:${parkControlKey(ctx, owner)}`, ephemeral: true });
    const feed = fakeCommand({ ...who, name: 'feed', sub: 'one', options: { dino, food: 'ferns' } });
    for (const i of [collect, feed]) {
      await routeInteraction(ctx, testRegistry, i.asInteraction(), dailyRouterHooks);
      expect(ctx.db.select().from(schema.seasonProgress).all().map(row => row.seasonIndex)).toEqual([699]);
    }
    expect(stats()).toEqual([500, 1, 1, 0]);
    expect(park().lastCollectionCreditDay).toBeNull();
    ctx.setNow(midnight);
    await routeInteraction(ctx, testRegistry, fakeCommand({ name: 'season', user: owner, guild: 'g' }).asInteraction(), dailyRouterHooks);
    expect(currentRow(ctx, owner)?.seasonIndex).toBe(700);
    expect(seasonPoints(ctx, owner)).toBe(0);
  });

  it('uses one refresh time even if the clock moves back between board and season reads', async () => {
    const { ctx } = setup();
    ctx.db.delete(schema.seasonProgress).run();
    ctx.db.delete(schema.dailyQuests).run();
    ctx.setNow(boundary - 31 * DAY_MS);
    rollSeason(ctx, owner);
    let reads = 0;
    const changing = { ...ctx, now: () => reads++ === 0 ? boundary : boundary - 1 };
    const i = fakeCommand({ name: 'hub', user: owner, createdTimestamp: boundary });
    await dailyRouterHooks.postDispatch!(changing, i.asChatInput(), { command: 'hub' });
    expect(ctx.db.select().from(schema.seasonProgress).all().map(row => row.seasonIndex).sort()).toEqual([698, 700]);
  });

  it('keeps the one-time hint for a reward already available in an existing season', async () => {
    const { ctx } = setup();
    ctx.setNow(midnight - 1);
    track(ctx, owner, 'battles_fought', 200);
    expect(seasonPoints(ctx, owner)).toBe(50);
    const open = async () => {
      const i = fakeCommand({ name: 'world', user: owner, createdTimestamp: ctx.now() });
      await testRegistry.findCommand('world')!.execute(ctx, i.asChatInput());
      await dailyRouterHooks.postDispatch!(ctx, i.asChatInput(), { command: 'world' });
      return i.replies;
    };
    expect(JSON.stringify((await open())[1])).toContain('/season');
    expect(await open()).toHaveLength(1);
  });

  it('ignores another park’s later board', () => {
    const { ctx, dino, park } = setup();
    getOrCreateUser(ctx, 'neighbor', 'Neighbor');
    ctx.db.insert(schema.dailyQuests).values({ userId: 'neighbor', dayKey: dayKeyUTC(midnight + DAY_MS),
      questId: 'feed_3', slot: 0, target: 3, baseline: 0 }).run();
    collectIncome(ctx, owner);
    feedDino(ctx, owner, dino, 'ferns');
    expect(park().lastCollectionCreditDay).toBe(dayIndex(midnight));
    expect(seasonPoints(ctx, owner)).toBe(1);
    expect(currentRow(ctx, owner)?.keeperDays).toBe(1);
  });
});
