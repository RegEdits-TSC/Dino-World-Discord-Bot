import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { makeCtx, fakeButton, fakeCommand, testRegistry } from './harness.js';
import { createDb, schema } from '../src/core/db/index.js';
import { DAY_MS, dayKeyUTC } from '../src/core/clock.js';
import { locksFor } from '../src/core/locks.js';
import { routeInteraction } from '../src/core/router.js';
import { readStat, track } from '../src/core/stats.js';
import { QUESTS } from '../src/data/quests.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import { protectPausedHubVisit, questProgress, rollDailyQuests } from '../src/modules/daily/service.js';
import { seasonScores } from '../src/modules/leaderboards/service.js';
import { claimSeason, currentRow, rollSeason, seasonPoints } from '../src/modules/daily/season.js';

const boundary = 700 * 30 * DAY_MS;
const keeper = 'p';

function setup(boardTime = boundary + DAY_MS) {
  const ctx = makeCtx({ nowMs: boardTime });
  Object.assign(ctx.config.modules, { daily: true, park: true, genelab: true, hatchery: true, expeditions: true });
  ctx.db.update(schema.keeperRelease).set({ firstSeason: 699 }).run();
  getOrCreateUser(ctx, keeper, 'Keeper');
  rollSeason(ctx, keeper);
  for (const [slot, questId] of ['breed_claim', 'hatch_1', 'expedition_1'].entries()) {
    ctx.db.insert(schema.dailyQuests).values({ userId: keeper, slot, dayKey: dayKeyUTC(boardTime),
      questId, baseline: 0, target: 1,
      // Include a retained quest with only its legacy ID.
      issuedDefinition: slot === 1 ? null : QUESTS.find(q => q.id === questId)! }).run();
  }
  const ready = () => {
    const at = boardTime - 1000;
    const parents = ['gallimimus', 'triceratops'].map(speciesId =>
      ctx.db.insert(schema.dinos).values({ userId: keeper, speciesId, hatchedAt: at, lastFedAt: at }).returning().get().id);
    const pairing = ctx.db.insert(schema.breedings).values({ userId: keeper, parentA: parents[0], parentB: parents[1],
      rarity: 'common', startedAt: at, readyAt: at }).returning().get();
    const egg = ctx.db.insert(schema.eggs).values({ userId: keeper, rarity: 'common', source: 'shop',
      obtainedAt: at, incubationStartedAt: at, hatchesAt: at }).returning().get();
    const trip = ctx.db.insert(schema.expeditions).values({ userId: keeper, siteId: 'coastal_dig',
      departedAt: at, returnsAt: at }).returning().get();
    return { pairing, egg, trip, parents };
  };
  const button = (customId: string) => fakeButton({ customId, user: keeper, guild: 'g', ephemeral: true });
  const run = (i: ReturnType<typeof fakeButton>) => routeInteraction(ctx, testRegistry, i.asInteraction(), ctx.config.modules.daily ? dailyRouterHooks : undefined);
  const collect = async (batch: ReturnType<typeof ready>, slash = false) => {
    await run(slash ? fakeCommand({ name: 'breed', sub: 'claim', user: keeper, guild: 'g' })
      : button(`breed:claim:${batch.pairing.id}`));
    await run(button(`hatch:crack:${batch.egg.id}`));
    await run(button(`exp:claim:${keeper}:${batch.trip.id}`));
  };
  const lifetime = () => (['breedings_claimed', 'eggs_hatched', 'expeditions_claimed'] as const)
    .map(stat => readStat(ctx, keeper, stat));
  const board = () => questProgress(ctx, keeper).map(q => q.progress);
  return { ctx, ready, collect, lifetime, board, boardTime, button, run };
}

describe('ready rewards while the game clock is behind an issued quest board', () => {
  it.each([boundary, boundary + DAY_MS])('keeps the rewards and resumes normal credit at %i', async day => {
    const { ctx, ready, collect, lifetime, board } = setup(day);
    const batch = ready();
    ctx.setNow(day - 1);
    expect(locksFor(ctx, keeper).dinos.has(batch.parents[0])).toBe(true);
    const cash = () => ctx.db.select().from(schema.users).get()!.cash;
    const before = cash();
    await collect(batch);
    expect(lifetime()).toEqual([1, 1, 1]);
    expect(locksFor(ctx, keeper).dinos.size).toBe(0);
    expect(ctx.db.select().from(schema.lots).all()).toHaveLength(1);
    expect(readStat(ctx, keeper, 'lots_built')).toBe(0);
    expect(ctx.db.select().from(schema.dinos).all()).toHaveLength(3);
    expect(ctx.db.select().from(schema.eggs).all().map(e => e.source).sort()).toEqual(['breeding', 'expedition']);
    const trip = ctx.db.select().from(schema.expeditions).get()!;
    expect(trip.claimedAt).toBe(day - 1);
    expect(cash()).toBe(before + trip.loot!.cash);
    await collect(batch);
    expect(lifetime()).toEqual([1, 1, 1]);
    expect(cash()).toBe(before + trip.loot!.cash);
    ctx.setNow(day);
    expect(board()).toEqual([0, 0, 0]);
    expect(seasonPoints(ctx, keeper)).toBe(0);
    expect(currentRow(ctx, keeper)).toMatchObject({ keeperDays: 0, keeperActions: 0, badgeAt: null });
    await collect(ready(), true);
    expect(board()).toEqual([1, 1, 1]);
    expect(lifetime()).toEqual([2, 2, 2]);
    expect(seasonPoints(ctx, keeper)).toBe(13);
    expect(currentRow(ctx, keeper)?.keeperDays).toBe(1);
  });

  it('does not unlock the badge or erase previously earned points on a slash claim', async () => {
    const { ctx, ready, boardTime, run, board } = setup();
    ready();
    track(ctx, keeper, 'expeditions_claimed', 50);
    track(ctx, keeper, 'battles_fought', 1000);
    track(ctx, keeper, 'eggs_hatched', 75);
    track(ctx, keeper, 'dinos_fed', 210);
    expect(seasonPoints(ctx, keeper)).toBe(795);
    ctx.setNow(boardTime - 1);
    await run(fakeCommand({ name: 'breed', sub: 'claim', user: keeper, guild: 'g' }));
    expect(readStat(ctx, keeper, 'breedings_claimed')).toBe(1);
    ctx.setNow(boardTime);
    expect(board()).toEqual([0, 1, 1]);
    expect(seasonPoints(ctx, keeper)).toBe(795);
    expect(currentRow(ctx, keeper)?.badgeAt).toBeNull();
  });

  it.each([[boundary, true], [boundary + DAY_MS, true], [boundary + DAY_MS, false]] as const)(
    'protects the first season head start at %i with Daily enabled = %s', async (day, enabled) => {
      const { ctx, ready, boardTime, run, button } = setup(day);
      // A board can commit before the first season opens, for example if preparation is interrupted.
      ctx.db.delete(schema.seasonProgress).run();
      ctx.db.update(schema.users).set({ ratingHighWater: 100 }).run();
      const { egg } = ready();
      ctx.config.modules.daily = enabled;
      ctx.setNow(boardTime - 1);
      await run(button(`hatch:crack:${egg.id}`));
      ctx.setNow(boardTime);
      ctx.config.modules.daily = true;
      rollSeason(ctx, keeper);
      expect(readStat(ctx, keeper, 'eggs_hatched')).toBe(1);
      expect(currentRow(ctx, keeper)?.headStart).toBe(4);
      expect(seasonPoints(ctx, keeper)).toBe(4);
    });

  it.each(['hatch', 'season'] as const)('keeps the first head start after opening /%s before Crack', async first => {
    const { ctx, ready, run, button } = setup(boundary);
    ctx.db.delete(schema.seasonProgress).run();
    ctx.db.update(schema.users).set({ ratingHighWater: 100 }).run();
    const { egg } = ready();
    ctx.setNow(boundary - 1);
    if (first === 'season') {
      const season = fakeCommand({ name: 'season', user: keeper, guild: 'g' });
      await run(season);
      expect(JSON.stringify(season.replies)).toContain('clock');
    }
    const hatch = fakeCommand({ name: 'hatch', options: { egg: egg.id }, user: keeper, guild: 'g' });
    await run(hatch);
    const card = hatch.replies[0] as { components: { toJSON(): { components: { custom_id: string }[] } }[] };
    const crack = card.components[0].toJSON().components[0].custom_id;
    expect(crack).toContain('hatch:crack:');
    await run(button(crack));
    ctx.setNow(boundary);
    expect(readStat(ctx, keeper, 'eggs_hatched')).toBe(1);
    expect(currentRow(ctx, keeper)?.headStart).toBe(4);
    expect(seasonPoints(ctx, keeper)).toBe(4);
  });

  it('does not open a season for a paused Hub visit alone', async () => {
    const { ctx, ready, run, button } = setup(boundary);
    ctx.db.delete(schema.seasonProgress).run();
    ctx.db.delete(schema.dailyQuests).run();
    ctx.db.update(schema.users).set({ ratingHighWater: 100 }).run();
    Object.assign(ctx.config.modules, { daily: false, hub: true });
    const { egg } = ready();
    ctx.setNow(boundary - 1);
    protectPausedHubVisit(ctx, keeper, boundary);
    await run(button(`hatch:crack:${egg.id}`));
    expect(readStat(ctx, keeper, 'eggs_hatched')).toBe(1);
    expect(ctx.db.select().from(schema.seasonProgress).all()).toHaveLength(0);
    ctx.config.modules.daily = true;
    ctx.setNow(boundary + 30 * DAY_MS);
    await run(fakeCommand({ name: 'season', user: keeper, guild: 'g' }));
    expect(currentRow(ctx, keeper)?.headStart).toBe(5); // Rating plus one discovery before the first season.
    expect(seasonPoints(ctx, keeper)).toBe(5);
    expect(currentRow(ctx, keeper)?.keeperDays).toBe(0);
  });

  it.each([
    [boundary, boundary],
    [boundary + DAY_MS, boundary + 2 * DAY_MS],
    [boundary - DAY_MS, boundary],
  ])('keeps the bonus on empty draw %i despite paused visit %i', async (draw, visit) => {
    const { ctx, ready, run, button } = setup(draw);
    ctx.db.delete(schema.seasonProgress).run();
    ctx.db.delete(schema.dailyQuests).run();
    ctx.db.update(schema.users).set({ ratingHighWater: 100 }).run();
    ctx.config.modules = { hub: true };
    if (visit === draw) protectPausedHubVisit(ctx, keeper, visit);
    ctx.config.modules.daily = true;
    rollDailyQuests(ctx, keeper);
    ctx.config.modules.daily = false;
    ctx.setNow(visit);
    if (visit !== draw) protectPausedHubVisit(ctx, keeper, visit);
    expect(ctx.db.select().from(schema.dailyQuests).all().map(q => q.slot).sort((a, b) => a - b)).toEqual([-2, -1]);
    ctx.config.modules.hatchery = true;
    const { egg } = ready();
    ctx.setNow(draw - 1);
    await run(button(`hatch:crack:${egg.id}`));
    ctx.setNow(draw);
    expect(readStat(ctx, keeper, 'eggs_hatched')).toBe(1);
    ctx.config.modules.daily = true;
    rollSeason(ctx, keeper);
    expect(currentRow(ctx, keeper)?.headStart).toBe(4);
    expect(seasonPoints(ctx, keeper)).toBe(4);
  });

  it('pays a single first bonus across overlapping openings of different seasons', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dw-season-open-'));
    const path = join(dir, 'park.db');
    const first = makeCtx({ db: createDb(path), nowMs: boundary - 1 });
    const second = makeCtx({ db: createDb(path), nowMs: boundary });
    try {
      second.db.$client.pragma('busy_timeout = 0');
      getOrCreateUser(first, keeper, 'Keeper');
      first.db.update(schema.users).set({ ratingHighWater: 100 }).run();
      const insert = first.db.insert.bind(first.db);
      let blocked = false;
      const spy = vi.spyOn(first.db, 'insert').mockImplementationOnce(table => {
        try { rollSeason(second, keeper); } catch (error) {
          if (!(error instanceof Error) || !/database is locked/i.test(error.message)) throw error;
          blocked = true;
        }
        return insert(table);
      });
      try { rollSeason(first, keeper); } finally { spy.mockRestore(); }
      rollSeason(second, keeper);
      expect([currentRow(first, keeper)?.headStart, currentRow(second, keeper)?.headStart]).toEqual([4, 0]);
      expect(blocked).toBe(true);
    } finally {
      first.db.$client.close();
      second.db.$client.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps both existing season scores fixed even if the clock rolls back again', async () => {
    const { ctx, boardTime, ready, run, button } = setup();
    ctx.setNow(boundary - 1);
    rollSeason(ctx, keeper);
    track(ctx, keeper, 'battles_fought', 200);
    const before = seasonPoints(ctx, keeper);
    expect(before).toBe(50);
    ctx.setNow(boardTime - 1);
    expect(seasonPoints(ctx, keeper)).toBe(before);
    await run(button(`breed:claim:${ready().pairing.id}`));
    expect(readStat(ctx, keeper, 'breedings_claimed')).toBe(1);
    for (const at of [boardTime, boundary - 1]) {
      ctx.setNow(at);
      expect(seasonScores(ctx, [keeper]).get(keeper)).toBe(before);
      expect(seasonPoints(ctx, keeper)).toBe(before);
    }
    expect(claimSeason(ctx, keeper).claimed).toEqual([]);
  });

  it('keeps progress independent when only a different player has a later board', async () => {
    const { ctx, boardTime, ready, collect, board } = setup();
    getOrCreateUser(ctx, 'neighbor', 'Neighbor');
    ctx.db.insert(schema.dailyQuests).values({ userId: 'neighbor', dayKey: dayKeyUTC(boardTime + DAY_MS),
      questId: 'hatch_1', slot: 0, baseline: 0, target: 1 }).run();
    await collect(ready());
    expect(seasonPoints(ctx, keeper)).toBe(13);
    expect(board()).toEqual([1, 1, 1]);
    expect(ctx.db.select().from(schema.dailyQuests).where(eq(schema.dailyQuests.userId, 'neighbor')).get()?.baseline).toBe(0);
  });

  it('rolls back the egg and credit together if correcting the quest baseline fails', async () => {
    const { ctx, ready, boardTime, run, button, lifetime, board } = setup();
    const { pairing, parents } = ready();
    ctx.setNow(boardTime - 1);
    ctx.db.$client.exec(`CREATE TRIGGER reject_offset BEFORE UPDATE OF baseline ON daily_quests
      BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END`);
    await run(button(`breed:claim:${pairing.id}`));
    expect(lifetime()).toEqual([0, 0, 0]);
    expect(locksFor(ctx, keeper).dinos.has(parents[0])).toBe(true);
    expect(ctx.db.select().from(schema.eggs).where(eq(schema.eggs.source, 'breeding')).all()).toHaveLength(0);
    ctx.setNow(boardTime);
    expect(board()).toEqual([0, 0, 0]);
    expect(currentRow(ctx, keeper)?.baselines.breedings_claimed).toBe(0);
  });
});
