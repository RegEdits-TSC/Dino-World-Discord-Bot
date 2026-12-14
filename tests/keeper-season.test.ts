import { afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { MessageFlags } from 'discord.js';
import { fakeButton, fakeCommand, makeCtx, testRegistry } from './harness.js';
import { dayKeyUTC } from '../src/core/clock.js';
import { routeInteraction } from '../src/core/router.js';
import { createDb, schema } from '../src/core/db/index.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readStat, track } from '../src/core/stats.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { collectIncome } from '../src/modules/park/income.js';
import { feedDino, feedAll, previewStoredMeals } from '../src/modules/care/service.js';
import { hatchEgg } from '../src/modules/hatchery/service.js';
import { startExpedition, claimExpedition } from '../src/modules/expeditions/service.js';
import { runFight } from '../src/modules/battles/service.js';
import { adminReset } from '../src/modules/admin/service.js';
import { beginDeletion, resolveDeletion } from '../src/modules/account/service.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import { claimSeason, currentRow, rollSeason, seasonPoints, stampSeasonBadge } from '../src/modules/daily/season.js';
import { keeperDetails } from '../src/modules/daily/keeper.js';
import { seasonScores } from '../src/modules/leaderboards/service.js';

const DAY = 86_400_000;
const START = 700 * 30 * DAY;
type Park = ReturnType<typeof makeCtx>;
const parks: Park[] = [];
afterEach(() => { for (const park of parks.splice(0)) park.db.$client.close(); });

function park(firstSeason = 700) {
  const c = makeCtx({ nowMs: START });
  parks.push(c);
  Object.assign(c.config.modules, { daily: true, care: true, hatchery: true, expeditions: true, park: true });
  c.db.update(schema.keeperRelease).set({ firstSeason }).run();
  getOrCreateUser(c, 'p', 'Park');
  rollSeason(c, 'p');
  return c;
}
function hatch(c: Park) {
  const egg = c.db.insert(schema.eggs).values({ userId: 'p', source: 'expedition', speciesId: 'triceratops',
    rarity: 'common', obtainedAt: c.now() - DAY, incubationStartedAt: c.now() - DAY, hatchesAt: c.now() }).returning().get();
  return hatchEgg(c, 'p', egg.id);
}
function collect(c: Park, pending = 1000) {
  c.db.update(schema.users).set({ pendingParkCash: pending, incomeSettledAt: c.now() }).where(eq(schema.users.discordId, 'p')).run();
  return collectIncome(c, 'p').amount;
}
function grant799(c: Park) {
  track(c, 'p', 'expeditions_claimed', 50);
  track(c, 'p', 'eggs_hatched', 75);
  track(c, 'p', 'dinos_fed', 360);
  track(c, 'p', 'battles_fought', 819);
  expect(seasonPoints(c, 'p')).toBe(799);
}

describe('keeper badge', () => {
  it('earns one badge over 18 nonconsecutive UTC days with the same wallet, claims and ranking as the old rules', () => {
    const keeper = park(), control = park(701);
    for (let n = 0; n < 18; n++) {
      for (const c of [keeper, control]) {
        c.setNow(START + (n + Math.floor(n / 4)) * DAY);
        if (n % 2 === 0) { collect(c); hatch(c); } else { hatch(c); collect(c); }
        hatch(c); // Another hatch on the same date contributes ordinary points.
        expect(currentRow(c, 'p')?.keeperDays).toBe(c === keeper ? n + 1 : 0);
        expect(currentRow(c, 'p')?.badgeAt).toBe(c === keeper && n === 17 ? c.now() : null);
      }
    }
    expect(seasonPoints(keeper, 'p')).toBeLessThan(800);
    expect(seasonScores(keeper)).toEqual(seasonScores(control));
    expect(claimSeason(keeper, 'p')).toEqual(claimSeason(control, 'p'));
    for (const table of [schema.txLog, schema.foodInventory, schema.seasonClaims]) {
      expect(keeper.db.select().from(table).all()).toEqual(control.db.select().from(table).all());
    }
    const original = currentRow(keeper, 'p')!.badgeAt;
    track(keeper, 'p', 'battles_fought', 1000);
    track(keeper, 'p', 'expeditions_claimed', 50);
    track(keeper, 'p', 'dinos_fed', 360);
    track(keeper, 'p', 'breedings_claimed', 36);
    expect(seasonPoints(keeper, 'p')).toBeGreaterThanOrEqual(800);
    expect(stampSeasonBadge(keeper, 'p')).toBe(false);
    expect(currentRow(keeper, 'p')!.badgeAt).toBe(original);
  });

  it('counts a funded housed meal and returned expedition; stored-only meals, repeated actions and zero payouts add no day', () => {
    const c = park();
    const stored = hatch(c);
    const housed = hatch(c);
    const lot = c.db.select().from(schema.lots).get()!;
    c.db.update(schema.dinos).set({ hunger: 20 }).run();
    feedAll(c, 'p', previewStoredMeals(c, 'p').key);
    expect(currentRow(c, 'p')?.keeperDays).toBe(0);
    c.setNow(START + DAY);
    expect(collect(c, 0)).toBe(0);
    c.db.update(schema.dinos).set({ lotId: lot.id, hunger: 30, lastFedAt: c.now() }).where(eq(schema.dinos.id, housed.dinoId)).run();
    c.economy.apply('p', { foods: { ferns: 25 } }, 'fixture', c.now());
    c.db.update(schema.dinos).set({ hunger: 40 }).where(eq(schema.dinos.id, stored.dinoId)).run();
    feedDino(c, 'p', stored.dinoId);
    expect(currentRow(c, 'p')?.keeperDay).not.toBe(Math.floor(c.now() / DAY));
    feedAll(c, 'p', previewStoredMeals(c, 'p').key);
    expect(currentRow(c, 'p')?.keeperActions).toBe(1);
    const trip = startExpedition(c, 'p', 'coastal_dig', null);
    c.setNow(trip.returnsAt);
    claimExpedition(c, 'p', trip.id);
    expect(currentRow(c, 'p')?.keeperDays).toBe(1);
    collect(c); hatch(c);
    expect(currentRow(c, 'p')?.keeperDays).toBe(1);
  });

  it('draws the opening board from the still-owned egg before a first hatch after midnight', async () => {
    const c = park();
    c.setNow(START + DAY - 1);
    const egg = c.db.insert(schema.eggs).values({ userId: 'p', source: 'expedition', speciesId: 'triceratops',
      rarity: 'common', obtainedAt: START, incubationStartedAt: START, hatchesAt: START + DAY }).returning().get();
    const prepared = dailyRouterHooks.preDispatch!(c, 'p')!;
    c.setNow(START + DAY);
    let observed = false;
    const click = fakeButton({ user: 'p', customId: `hatch:crack:${egg.id}` });
    await routeInteraction({ ...prepared, preparePlayerProgress(at, id) {
      if (!observed) {
        expect(at.now()).toBe(START + DAY);
        expect(at.db.select().from(schema.eggs).where(eq(schema.eggs.id, egg.id)).get()?.userId).toBe('p');
        expect(at.db.select().from(schema.dinos).all()).toHaveLength(0);
      }
      prepared.preparePlayerProgress?.(at, id);
      const board = at.db.select().from(schema.dailyQuests).where(eq(schema.dailyQuests.userId, id)).all();
      expect(board.length).toBeGreaterThan(0);
      expect(board.every(row => row.dayKey === dayKeyUTC(at.now()))).toBe(true);
      observed = true;
    } }, testRegistry, click.asInteraction());
    expect(observed).toBe(true);
    const board = c.db.select().from(schema.dailyQuests).where(eq(schema.dailyQuests.userId, 'p')).all();
    expect(board.length).toBeGreaterThan(0);
    expect(board.every(row => row.dayKey === dayKeyUTC(START + DAY))).toBe(true);
    expect(readStat(c, 'p', 'eggs_hatched')).toBe(1);
    expect(currentRow(c, 'p')).toMatchObject({ keeperDay: Math.floor(c.now() / DAY), keeperActions: 2, keeperDays: 0 });
    expect(c.db.select().from(schema.dinos).all()).toHaveLength(1);
    expect(c.db.select().from(schema.eggs).all()).toHaveLength(0);
  });

  it('rolls a keeper mark back with a failed gameplay write and ignores disabled activities', () => {
    const c = park();
    collect(c);
    c.config.modules.hatchery = false;
    hatch(c);
    expect(currentRow(c, 'p')?.keeperDays).toBe(0);
    c.config.modules.hatchery = true;
    c.db.$client.exec("CREATE TRIGGER fail_keeper BEFORE UPDATE OF keeper_days ON season_progress BEGIN SELECT RAISE(ABORT,'keeper fixture'); END");
    const dinos = c.db.select().from(schema.dinos).all();
    expect(() => hatch(c)).toThrow('keeper fixture');
    expect(c.db.select().from(schema.dinos).all()).toEqual(dinos);
    expect(currentRow(c, 'p')?.keeperDays).toBe(0);
    c.db.$client.exec('DROP TRIGGER fail_keeper');
    c.config.modules.daily = false;
    hatch(c);
    expect(currentRow(c, 'p')?.keeperDays).toBe(0);
    c.config.modules.daily = true;
    hatch(c);
    expect(currentRow(c, 'p')?.keeperDays).toBe(1);
  });

  it.each([700, 701])('stamps an 800-point battle before a delayed reply with keeper cutover at %i', async firstSeason => {
    const c = park(firstSeason);
    c.setNow(START + 30 * DAY - 1);
    grant799(c);
    const d = c.db.insert(schema.dinos).values({ userId: 'p', speciesId: 'tyrannosaurus', hunger: 100,
      lastFedAt: c.now(), hatchedAt: c.now(), battleXp: 999_999 }).returning().get();
    runFight(c, 'p', 'coastal_dig_1', [d.id]);
    const stamp = c.now();
    expect(currentRow(c, 'p')?.badgeAt).toBe(stamp);
    c.setNow(stamp + 1);
    await dailyRouterHooks.postDispatch!(c, fakeCommand({ user: 'p', name: 'season' }).asChatInput(), { command: 'season' });
    expect(currentRow(c, 'p')?.badgeAt).toBeNull();
    expect(c.db.select().from(schema.seasonProgress).where(eq(schema.seasonProgress.seasonIndex, 700)).get()?.badgeAt).toBe(stamp);
  });

  it('gives two writers one badge and retains its first timestamp', () => {
    const dir = mkdtempSync(join(tmpdir(), 'keeper-writers-'));
    const path = join(dir, 'game.sqlite');
    const a = makeCtx({ db: createDb(path), nowMs: START });
    const b = makeCtx({ db: createDb(path), nowMs: START + 1 });
    try {
      a.config.modules.daily = b.config.modules.daily = true;
      a.db.update(schema.keeperRelease).set({ firstSeason: 700 }).run();
      getOrCreateUser(a, 'p', 'Park');
      rollSeason(a, 'p');
      a.db.update(schema.seasonProgress).set({ keeperDays: 18 }).run();
      b.db.$client.pragma('busy_timeout = 0');
      a.db.transaction(() => {
        expect(stampSeasonBadge(a, 'p')).toBe(true);
        expect(() => stampSeasonBadge(b, 'p')).toThrow(/locked|busy/i);
      }, { behavior: 'immediate' });
      expect(stampSeasonBadge(b, 'p')).toBe(false);
      expect(currentRow(b, 'p')?.badgeAt).toBe(START);
    } finally { b.db.$client.close(); a.db.$client.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('protects old dates and refuses both award routes after a newer season opens', async () => {
    const c = park();
    c.setNow(START + 28 * DAY);
    grant799(c); collect(c, 0);
    // Seed a near-complete park, then send qualifying actions under an older clock.
    c.db.update(schema.seasonProgress).set({ keeperDays: 17, keeperDay: Math.floor(c.now() / DAY), keeperActions: 8 }).run();
    c.setNow(c.now() - DAY); hatch(c); // The ordinary hatching source is already capped.
    expect(currentRow(c, 'p')?.keeperDays).toBe(17);
    expect(keeperDetails(c, currentRow(c, 'p')!)).toContain('clock catches up');
    c.setNow(START + 30 * DAY); rollSeason(c, 'p'); collect(c);
    const before = seasonPoints(c, 'p');
    const lifetime = readStat(c, 'p', 'eggs_hatched');
    c.setNow(START + 29 * DAY); collect(c); hatch(c);
    expect(seasonPoints(c, 'p')).toBeGreaterThanOrEqual(800);
    expect(stampSeasonBadge(c, 'p')).toBe(false);
    const cmd = fakeCommand({ name: 'season', user: 'p' });
    await routeInteraction(c, testRegistry, cmd.asInteraction());
    expect(JSON.stringify(cmd.replies[0])).toContain('clock is behind');
    expect(currentRow(c, 'p')).toMatchObject({ keeperDays: 17, badgeAt: null });
    c.setNow(START + 30 * DAY);
    expect(seasonPoints(c, 'p')).toBe(before);
    expect(readStat(c, 'p', 'eggs_hatched')).toBe(lifetime + 1);
  });

  it('shows the remaining activities and counts a trip in the season it is claimed', () => {
    const c = park(701);
    c.setNow(START + 30 * DAY - 1);
    const trip = startExpedition(c, 'p', 'coastal_dig', null);
    expect(currentRow(c, 'p')?.keeperActions).toBe(0);
    c.setNow(trip.returnsAt);
    rollSeason(c, 'p');
    const panel = () => keeperDetails(c, currentRow(c, 'p')!);
    expect(panel()).toContain('Complete two different');
    claimExpedition(c, 'p', trip.id);
    expect(panel()).toContain('One more different');
    Object.assign(c.config.modules, { care: false, expeditions: false, hatchery: false, park: false });
    expect(panel()).toContain('Too few activities');
    c.config.modules.hatchery = true;
    expect(panel()).toContain('One more different');
    hatch(c);
    expect(panel()).toContain('Today’s keeper day is complete');
    c.setNow(c.now() + DAY);
    expect(panel()).toContain('Too few activities');
    c.config.modules.park = true;
    expect(panel()).toContain('Complete two different');
    expect(currentRow(c, 'p')?.keeperDays).toBe(1);
  });

  it('keeps details private, read-only and bound to the owner, original park and season', async () => {
    const c = park();
    collect(c);
    const open = fakeCommand({ name: 'season', user: 'p' });
    await routeInteraction(c, testRegistry, open.asInteraction());
    expect(open.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    const seasonCard = JSON.stringify(open.replies[0]);
    const id = seasonCard.match(/season:keeper:p:700:[a-zA-Z0-9_-]+/)![0];
    expect(seasonCard).not.toMatch(/keeper days|Done —/);
    async function click(user: string) {
      const i = fakeButton({ user, customId: id });
      await routeInteraction(c, testRegistry, i.asInteraction(), dailyRouterHooks);
      expect(i.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
      return JSON.stringify(i.replies[0]);
    }
    expect(await click('other')).toContain('Not your');
    expect(c.db.select().from(schema.users).all()).toHaveLength(1);
    track(c, 'p', 'expeditions_claimed', 20);
    expect(await click('p')).toContain('Done — Collect');
    expect(c.db.select().from(schema.seasonClaims).all()).toHaveLength(0);
    c.setNow(START + 30 * DAY); expect(await click('p')).toContain('ended');
    c.setNow(START); adminReset(c, 'p');
    expect(await click('p')).toContain('expired');
    expect(currentRow(c, 'p')).toBeUndefined();
    rollSeason(c, 'p');
    expect(await click('p')).toContain('expired');
    track(c, 'p', 'expeditions_claimed', 20);
    const stale = fakeButton({ customId: id.replace('season:keeper:', 'season:claim:'), user: 'p' });
    c.db.update(schema.users).set({ displayName: 'Replacement' }).where(eq(schema.users.discordId, 'p')).run();
    const beforeStale = currentRow(c, 'p');
    await routeInteraction(c, testRegistry, stale.asInteraction(), dailyRouterHooks);
    expect(currentRow(c, 'p')).toEqual(beforeStale);
    expect(c.db.select().from(schema.users).where(eq(schema.users.discordId, 'p')).get()?.displayName).toBe('Replacement');
    expect(JSON.stringify(stale.replies[0])).toContain('expired');
    expect(c.db.select().from(schema.seasonClaims).all()).toHaveLength(0);
    const token = beginDeletion(c, 'p')!;
    resolveDeletion(c, 'p', token, true);
    expect(currentRow(c, 'p')).toBeUndefined();
    expect(await click('p')).toContain('expired');
  });
});
