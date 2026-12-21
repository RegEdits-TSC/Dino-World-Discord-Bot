import { and, desc, eq, gt, gte, isNotNull, isNull, lt, lte, or, sql } from 'drizzle-orm';
import { schema } from '../../core/db/index.js';
import type { Ctx } from '../../core/context.js';
import { dayIndex, seasonIndexFor, seasonFor, seasonDay, seasonNumberOf, SEASON_DAYS, type Season } from '../../core/world.js';
import { dayKeyUTC } from '../../core/clock.js';
import { hasLaterHubVisit, HUB_VISIT_SLOT, newerQuestDay, readStats, STATS, track, type StatId } from '../../core/stats.js';
import {
  HEAD_START_CAP, SEASON_SOURCES, SEASON_CAPSTONE, pointsFrom,
  type SeasonSource, type SeasonRung,
} from '../../data/seasons.js';
import { hasNewerSeason, keeperAvailable, KEEPER_DAYS, markKeeperActivity, type KeeperActivity } from './keeper.js';
import { parkControlKey } from '../park/control-key.js';
import { dexProgress } from '../dex/service.js';
import type { FoodId } from '../../data/foods.js';

export function currentRow(ctx: Ctx, userId: string) {
  return ctx.db.select().from(schema.seasonProgress)
    .where(and(
      eq(schema.seasonProgress.userId, userId),
      eq(schema.seasonProgress.seasonIndex, seasonIndexFor(ctx.now())),
    )).get();
}

/**
 * A veteran head start, paid once on a player's FIRST season ever — not on calendar
 * season 1, so a returning player who first appears in season 5 is still credited and a
 * genuinely new account computes to ~0 with no special case.
 *
 * Reads ONLY signals that are complete for every account: species_seen (credited at all
 * three mint/transfer sites and backfilled by scripts/backfill-species-seen.ts), battle
 * stars, and ratingHighWater. Achievement claims are excluded even though they look like
 * the obvious fourth term — 7 of 12 ACHIEVEMENTS tracks sit on user_stats counters
 * migration 0006 never backfilled, so including them would under-credit the oldest
 * accounts, the same inversion legacyPoints was built across three other tables to avoid.
 *
 * Rating is divided by 25, not 10, so its term (max 40) stays the smallest of the three:
 * it is the one signal a veteran can still move DURING the season, and weighting it
 * heavier would drift toward double-counting live progress.
 */
export function headStartFor(ctx: Ctx, userId: string): number {
  const user = ctx.db.select().from(schema.users)
    .where(eq(schema.users.discordId, userId)).get();
  if (!user) return 0;
  const stars = ctx.db.select().from(schema.battleProgress)
    .where(eq(schema.battleProgress.userId, userId)).all()
    .reduce((s, r) => s + r.stars, 0);
  const species = dexProgress(ctx, userId).seen;
  return Math.min(HEAD_START_CAP, species + stars + Math.floor(user.ratingHighWater / 25));
}

/**
 * Freeze this season's baselines. Lazy and idempotent, the same shape as
 * rollDailyQuests — but WITHOUT its delete-other-keys sweep: past rows are retained
 * because badgeAt on one is the permanent record of that season's capstone.
 *
 * Freezes EVERY StatId, not only the ones SEASON_SOURCES currently reads. A source added
 * in a later season would otherwise find no baseline key, read it as 0, and credit that
 * player's entire lifetime counter in a single tick.
 */
export function rollSeason(context: Ctx, userId: string, source: 'activity' | 'access' = 'activity'): void {
  const now = context.now();
  const ctx = { ...context, now: () => now };
  if (currentRow(ctx, userId)) return;
  // Two connections can open different seasons, so the per-season unique
  // key alone cannot protect the once-per-park bonus.
  ctx.db.transaction(() => {
    // Opening a card or refreshing progress must wait for a saved Hub date.
    // Settling gameplay can still need the baseline of an already issued board.
    if (source === 'access' && hasLaterHubVisit(ctx, userId, dayKeyUTC(now))) return;
    openSeason(ctx, userId, now);
  }, { behavior: 'immediate' });
}

// A later visit is a clock guard, but cannot replace an earlier issued
// board. Include today's draw when opening the board's own season.
function latestDrawAt(ctx: Ctx, userId: string, now: number): number | undefined {
  const q = schema.dailyQuests;
  const row = ctx.db.select({ day: q.dayKey }).from(q)
    .where(and(eq(q.userId, userId), gte(q.dayKey, dayKeyUTC(now)), gt(q.slot, HUB_VISIT_SLOT)))
    .orderBy(desc(q.dayKey)).limit(1).get();
  if (!row) return;
  const at = Date.parse(row.day + 'T00:00:00Z');
  return Number.isFinite(at) ? at : undefined;
}

function openSeason(ctx: Ctx, userId: string, now: number): void {
  const user = ctx.db.select().from(schema.users)
    .where(eq(schema.users.discordId, userId)).get();
  if (!user) return;
  if (currentRow(ctx, userId)) return;
  const seasonIndex = seasonIndexFor(now);
  const stats = readStats(ctx, userId);
  const baselines: Record<string, number> = {};
  for (const stat of Object.keys(STATS) as StatId[]) baselines[stat] = stats[stat] ?? 0;
  // First season EVER for this player, not season 1 of the calendar.
  const isFirstEver = ctx.db.select().from(schema.seasonProgress)
    .where(eq(schema.seasonProgress.userId, userId)).get() === undefined;
  // A board can commit before its season opens. An older preview must
  // not spend the park's one-time head start on a previous season.
  if (isFirstEver && newerQuestDay(ctx, userId, now)) {
    const boardAt = latestDrawAt(ctx, userId, now);
    if (boardAt === undefined || seasonIndexFor(boardAt) > seasonIndex) return;
  }
  ctx.db.insert(schema.seasonProgress).values({
    userId, seasonIndex, baselines,
    tradeCredits: singleTradeCredit(ctx, seasonIndex) ? 0 : null,
    headStart: isFirstEver ? headStartFor(ctx, userId) : 0,
    createdAt: now,
  }).onConflictDoNothing().run();
}

function singleTradeCredit(ctx: Ctx, index: number): boolean {
  const release = ctx.db.select().from(schema.tradeSeasonRelease).where(eq(schema.tradeSeasonRelease.id, 1)).get();
  if (!release) throw new Error('Missing trade season schedule');
  return index >= release.firstSeason;
}

// Trade acceptance has already opened both season rows inside its writer transaction.
// Claim separately so one partner can still earn points after the other has earned theirs.
function creditTradeDay(ctx: Ctx, userId: string, index: number): void {
  const p = schema.seasonProgress;
  const day = dayIndex(ctx.now());
  ctx.db.update(p).set({ tradeCreditDay: day, tradeCredits: sql`${p.tradeCredits} + 1` })
    .where(and(eq(p.userId, userId), eq(p.seasonIndex, index), isNotNull(p.tradeCredits),
      or(isNull(p.tradeCreditDay), lt(p.tradeCreditDay, day)))).run();
}

export interface SeasonBreakdown { source: SeasonSource; points: number }
export interface SeasonRungView { idx: number; rung: SeasonRung; unlocked: boolean; claimed: boolean }
export interface SeasonView {
  index: number; number: number; season: Season;
  dayOfSeason: number; daysLeft: number;
  singleTradeCredit: boolean;
  headStart: number; points: number;
  breakdown: SeasonBreakdown[]; rungs: SeasonRungView[];
  badgeAt: number | null;
  // High-water mark for the rung-unlocked hint (src/modules/daily/hooks.ts): the
  // highest rung idx already announced, -1 meaning none yet. Exposed here (rather than
  // making hooks.ts re-query currentRow itself) for the same reason badgeAt is —
  // one row read serves every consumer of this view.
  hintedRung: number;
}

/** Batches with ONE readStats call — never a query per source. */
export function seasonPoints(ctx: Ctx, userId: string): number {
  const row = currentRow(ctx, userId);
  if (!row) return 0;
  const stats = readStats(ctx, userId);
  return pointsFrom(row.baselines, stats, row.headStart, row.tradeCredits).total;
}

export function seasonView(ctx: Ctx, userId: string): SeasonView | null {
  const row = currentRow(ctx, userId);
  if (!row) return null;
  const now = ctx.now();
  const stats = readStats(ctx, userId);
  const { total: points, breakdown } = pointsFrom(row.baselines, stats, row.headStart, row.tradeCredits);
  const ladder = ctx.db.select({ rungs: schema.seasonRewardLadders.rungs }).from(schema.seasonRewardLadders)
    .where(lte(schema.seasonRewardLadders.firstSeason, row.seasonIndex))
    .orderBy(desc(schema.seasonRewardLadders.firstSeason)).limit(1).get();
  if (!ladder) throw new Error('Missing reward schedule for season ' + row.seasonIndex);
  const claimed = new Set(ctx.db.select().from(schema.seasonClaims)
    .where(and(
      eq(schema.seasonClaims.userId, userId),
      eq(schema.seasonClaims.seasonIndex, row.seasonIndex),
    )).all().map((c) => c.rung));
  return {
    index: row.seasonIndex,
    singleTradeCredit: row.tradeCredits !== null,
    number: seasonNumberOf(row.seasonIndex),
    season: seasonFor(now),
    dayOfSeason: seasonDay(now),
    daysLeft: SEASON_DAYS - seasonDay(now) + 1,
    headStart: row.headStart,
    points,
    breakdown,
    rungs: ladder.rungs.map((rung, idx) => ({
      idx, rung, unlocked: points >= rung.points, claimed: claimed.has(idx),
    })),
    badgeAt: row.badgeAt,
    hintedRung: row.hintedRung,
  };
}

/**
 * Stamp the high-water mark for the rung-unlocked hint after a successful send —
 * mirrors the quest side's notifiedAt-after-send discipline in
 * dailyRouterHooks.postDispatch: an errored followUp must leave the hint owed, so this
 * is called only once the send has actually succeeded, never before.
 *
 * Discord replies can finish out of order. An older success must not lower
 * the highest delivered rung and cause the next action to repeat a hint.
 */
export function stampSeasonHint(ctx: Ctx, userId: string, seasonIndex: number, topReady: number): void {
  ctx.db.update(schema.seasonProgress).set({ hintedRung: topReady })
    .where(and(
      eq(schema.seasonProgress.userId, userId),
      eq(schema.seasonProgress.seasonIndex, seasonIndex),
      lt(schema.seasonProgress.hintedRung, topReady),
    )).run();
}

export interface SeasonClaimResult {
  claimed: SeasonRungView[];
  rewards: { cash: number; shards: number; foods: Partial<Record<FoodId, number>> };
  eggs: Array<'rare' | 'epic'>;
}

type ClaimOptions = { existingOnly: true } | { existingOnly?: false; prepareAction?: (at?: number) => Ctx };

/**
 * Pays every unlocked-unclaimed rung of the CURRENT season in one transaction with a
 * single summed apply — the claimAchievements shape, so 'season:rungs' produces exactly
 * one tx_log row for the cash/shard pair however many rungs it covers. An empty claim
 * creates no rewards or ledger entries. Acquire the writer before reading eligibility.
 *
 * Scoped to the current season only. A rung unlocked last season and never claimed is
 * forfeited by design, exactly as claimQuests forfeits an unclaimed board after midnight.
 * The BADGE is not claimed here — it is stamped on crossing, by stampSeasonBadge below,
 * precisely so it survives this forfeiture.
 */
export function claimSeason(ctx: Ctx, userId: string): SeasonClaimResult;
export function claimSeason(ctx: Ctx, userId: string, offered: number, park?: string, options?: ClaimOptions): SeasonClaimResult | null;
export function claimSeason(context: Ctx, userId: string, offered?: number, park?: string, options?: ClaimOptions): SeasonClaimResult | null {
  return context.db.transaction(() => {
    const now = context.now();
    const ctx = { ...context, now: () => now };
    const index = seasonIndexFor(now);
    if (offered !== undefined && offered !== index) return null;
    if (park !== undefined && parkControlKey(ctx, userId) !== park) return null;
    if (hasNewerSeason(ctx, userId, index)) return offered === undefined ? { claimed: [], rewards: { cash: 0, shards: 0, foods: {} }, eggs: [] } : null;
    const activeCard = offered !== undefined && !options?.existingOnly;
    if (activeCard) {
      // Prepare and bind only after rechecking the offered park under the payout lock.
      options?.prepareAction?.(now);
      rollSeason(ctx, userId, 'access');
    }
    const view = seasonView(ctx, userId);
    if (!view && activeCard) return null;
    const claimable = view?.rungs.filter(r => r.unlocked && !r.claimed) ?? [];
    if (!view || !claimable.length) return { claimed: [], rewards: { cash: 0, shards: 0, foods: {} }, eggs: [] };

    const rewards = { cash: 0, shards: 0, foods: {} as Partial<Record<FoodId, number>> };
    const eggs: Array<'rare' | 'epic'> = [];
    for (const r of claimable) {
      rewards.cash += r.rung.rewards.cash ?? 0;
      rewards.shards += r.rung.rewards.shards ?? 0;
      if (r.rung.rewards.food) {
        const { foodId, qty } = r.rung.rewards.food;
        rewards.foods[foodId] = (rewards.foods[foodId] ?? 0) + qty;
      }
      if (r.rung.rewards.eggRarity) eggs.push(r.rung.rewards.eggRarity);
    }

    for (const r of claimable) {
      ctx.db.insert(schema.seasonClaims)
        .values({ userId, seasonIndex: view.index, rung: r.idx, claimedAt: now })
        .run();
    }
    ctx.economy.apply(userId, rewards, 'season:rungs', now);
    for (const rarity of eggs) {
      ctx.db.insert(schema.eggs).values({
        userId, rarity, speciesId: null, source: 'quest', obtainedAt: now,
      }).run();
    }
    return { claimed: claimable, rewards, eggs };
  }, { behavior: 'immediate' });
}

/**
 * Grant the capstone badge on CROSSING. Returns true only on the call that stamps it.
 *
 * Called from dailyRouterHooks.postDispatch — a WRITE context. It must never be reached
 * from seasonView, visitPayload or any leaderboard path: those run against other players'
 * ids, and the repo rule (src/modules/park/ranks.ts's legacyRank/bumpLegacyBest split) is
 * that a read path must never mutate a row belonging to a user who took no action.
 *
 * Guarded on badgeAt IS NULL so it is idempotent and the stamped instant never moves.
 */
export function stampSeasonBadge(context: Ctx, userId: string): boolean {
  return context.db.transaction(() => {
    const now = context.now();
    const ctx = { ...context, now: () => now };
    const row = currentRow(ctx, userId);
    if (!row || row.badgeAt !== null || hasNewerSeason(ctx, userId, row.seasonIndex)) return false;
    const keeper = row.keeperDays >= KEEPER_DAYS && keeperAvailable(ctx, row.seasonIndex);
    if (!keeper && pointsFrom(row.baselines, readStats(ctx, userId), row.headStart, row.tradeCredits).total < SEASON_CAPSTONE) return false;
    return ctx.db.update(schema.seasonProgress).set({ badgeAt: now }).where(and(
      eq(schema.seasonProgress.userId, userId), eq(schema.seasonProgress.seasonIndex, row.seasonIndex),
      isNull(schema.seasonProgress.badgeAt),
    )).run().changes === 1;
  }, { behavior: 'immediate' });
}

// Called under the gameplay writer lock, before a discovery or better care
// can raise the head start of a drawn board whose season setup was interrupted.
// A protected Hub date alone never opens a season.
export function preserveIssuedSeason(ctx: Ctx, userId: string, now: number): boolean {
  if (!newerQuestDay(ctx, userId, now)) return false;
  const boardAt = latestDrawAt(ctx, userId, now);
  if (boardAt !== undefined) rollSeason({ ...ctx, now: () => boardAt }, userId);
  return true;
}

// All callers already hold their gameplay writer transaction. Freeze the baseline before
// the counter changes and settle the badge at the action time even if Discord replies later.
export function trackSeasonAction(context: Ctx, userId: string, stat: StatId, delta: number, activity?: KeeperActivity): void {
  const now = context.now();
  const ctx = { ...context, now: () => now };
  const index = seasonIndexFor(now);
  if (delta <= 0) return;
  // Meals and ready items remain available during a clock rollback. Only
  // lifetime counts advance. Collection checks before reserving its daily point.
  const checkBoard = stat === 'dinos_fed' || stat === 'breedings_claimed'
    || stat === 'eggs_hatched' || stat === 'expeditions_claimed';
  const behind = checkBoard && preserveIssuedSeason(ctx, userId, now);
  const lifetimeOnly = !ctx.config.modules.daily || behind;
  if (lifetimeOnly || hasNewerSeason(ctx, userId, index)) {
    // Offset all affected season baselines in the same transaction as the reward.
    const p = schema.seasonProgress;
    // A second clock rollback can display an older leaderboard. Activity
    // behind its board must leave every retained score unchanged.
    let affectedSeasons;
    if (!behind) {
      // A pause can span rollover without opening a row. In that case the
      // newest stored season must still exclude paused activity.
      const latest = lifetimeOnly ? ctx.db.select({ index: p.seasonIndex }).from(p)
        .where(eq(p.userId, userId)).orderBy(desc(p.seasonIndex)).limit(1).get() : undefined;
      const first = lifetimeOnly ? Math.min(index, latest?.index ?? index) : index + 1;
      affectedSeasons = gte(p.seasonIndex, first);
    }
    const path = '$.' + stat;
    ctx.db.update(p).set({
      baselines: sql`json_set(${p.baselines}, ${path}, coalesce(json_extract(${p.baselines}, ${path}), 0) + ${delta})`,
    }).where(and(eq(p.userId, userId), affectedSeasons)).run();
    track(ctx, userId, stat, delta, lifetimeOnly ? 'lifetime-only' : 'normal');
    return;
  }
  const keeper = keeperAvailable(ctx, index);
  if (keeper) rollSeason(ctx, userId);
  if (stat === 'trades_completed') creditTradeDay(ctx, userId, index);
  track(ctx, userId, stat, delta);
  if (keeper && activity) {
    const row = currentRow(ctx, userId);
    if (row) markKeeperActivity(ctx, row, activity);
  }
  stampSeasonBadge(ctx, userId);
}

/** Pure read. Safe for another player's id — see stampSeasonBadge's note. */
export function seasonBadges(ctx: Ctx, userId: string): { count: number; latest: number | null } {
  const rows = ctx.db.select().from(schema.seasonProgress)
    .where(and(
      eq(schema.seasonProgress.userId, userId),
      isNotNull(schema.seasonProgress.badgeAt),
    )).all();
  if (!rows.length) return { count: 0, latest: null };
  return { count: rows.length, latest: Math.max(...rows.map((r) => r.seasonIndex)) };
}
