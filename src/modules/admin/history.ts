import { and, count, eq, gt, isNotNull, isNull, lte, or, sql, type SQL } from 'drizzle-orm';
import type { SQLiteTable } from 'drizzle-orm/sqlite-core';
import type { Ctx } from '../../core/context.js';
import { TRADE_EXPIRY_MS } from '../../data/trade.js';
import { outgoingOffersUsed } from '../trading/usage.js';
import { STATS } from '../../core/stats.js';
import { ATTRACTIONS } from '../../data/attractions.js';
import { RARITY_LADDER } from '../../data/breeding.js';
import { FACILITIES } from '../../data/facilities.js';
import { FOODS } from '../../data/foods.js';
import { PADDOCKS } from '../../data/paddocks.js';
import { allSpecies } from '../../data/species/index.js';
import { DAY_MS } from '../../core/clock.js';
import { schema } from '../../core/db/index.js';

const { ownerActions, users, foodInventory, eggs, dinos, lots, attractions, trades, duels } = schema;
type Entry = typeof ownerActions.$inferInsert;
type Totals = Record<string, number>;
// Legacy database strings are not necessarily catalog values. Do not pass
// unknown keys through to a retained record, even in a private response.
const categories = {
  Food: new Set(Object.keys(FOODS)), Listed: new Set(Object.keys(FOODS)),
  Dinosaur: new Set(allSpecies().map(s => s.id)), Egg: new Set<string>(RARITY_LADDER),
  Lot: new Set([...Object.keys(PADDOCKS), ...Object.keys(FACILITIES)]),
  Attraction: new Set(Object.keys(ATTRACTIONS)), Lifetime: new Set(Object.keys(STATS)),
};
export const OWNER_HISTORY_TTL = 30 * DAY_MS;

export function pruneOwnerHistory(ctx: Ctx) {
  ctx.db.delete(ownerActions).where(lte(ownerActions.createdAt, ctx.now() - OWNER_HISTORY_TTL)).run();
}

// Take both readings inside the caller's write transaction. Never serialize a
// park, a ledger row, a Discord interaction, or the optional reversal message.
export function ownerTotals(ctx: Ctx, target: string, scope: 'give' | 'reverse' | 'reset'): Totals {
  const park = ctx.db.select({
    'Sale shards earned this window': users.shardsWindowEarned,
    Cash: users.cash, Shards: users.shards, 'Pending cash': users.pendingParkCash,
    'Rating (hundredths)': users.parkRating, 'Best rating (hundredths)': users.ratingHighWater,
    'Best attendance': users.attendanceHighWater, 'Best rank': users.legacyRankBest,
    'Quest streak': users.questStreak, 'Best streak': users.questStreakBest,
    'Chest days': users.questChestDays, Energy: users.energy, 'Duel rating': users.duelRating,
  }).from(users).where(eq(users.discordId, target)).get();
  if (!park) throw new Error('Missing park for owner action');
  const totals: Totals = { ...park };
  const add = (type: keyof typeof categories, key: string, value: number) => {
    const name = type + ' ' + (categories[type].has(key) ? key : 'Unknown');
    totals[name] = (totals[name] ?? 0) + value;
  };
  const foods = ctx.db.select({ key: foodInventory.foodId, qty: foodInventory.qty, listed: foodInventory.listedQty })
    .from(foodInventory).where(eq(foodInventory.userId, target)).all();
  for (const food of foods) {
    add('Food', food.key, food.qty);
    add('Listed', food.key, food.listed);
  }
  if (scope === 'reverse') return totals;

  // Only catalog keys and counts. No individual animal, custom name or other player.
  for (const row of ctx.db.select({ key: dinos.speciesId, n: count() }).from(dinos)
    .where(eq(dinos.userId, target)).groupBy(dinos.speciesId).all()) add('Dinosaur', row.key, row.n);
  for (const row of ctx.db.select({ key: eggs.rarity, n: count() }).from(eggs)
    .where(eq(eggs.userId, target)).groupBy(eggs.rarity).all()) add('Egg', row.key, row.n);
  const rows = (table: SQLiteTable, filter: SQL | undefined) =>
    ctx.db.select({ n: count() }).from(table).where(filter).get()!.n;
  totals['Species discovered'] = rows(schema.speciesSeen, eq(schema.speciesSeen.userId, target));
  if (scope === 'give') return totals;

  for (const row of ctx.db.select({ key: lots.kind, n: count() }).from(lots)
    .where(eq(lots.userId, target)).groupBy(lots.kind).all()) add('Lot', row.key, row.n);
  for (const row of ctx.db.select({ key: attractions.kind, n: count() }).from(attractions)
    .where(eq(attractions.userId, target)).groupBy(attractions.kind).all()) add('Attraction', row.key, row.n);
  const { seasonProgress, battleProgress, personalDuelResults, userStats } = schema;
  for (const row of ctx.db.select({ key: userStats.stat, value: userStats.value }).from(userStats)
    .where(eq(userStats.userId, target)).all()) add('Lifetime', row.key, row.value);
  totals['Tour shares'] = rows(schema.parkTourShares, eq(schema.parkTourShares.userId, target));
  totals['Keeper days'] = ctx.db.select({ value: sql<number>`coalesce(sum(${seasonProgress.keeperDays}), 0)` })
    .from(seasonProgress).where(eq(seasonProgress.userId, target)).get()!.value;
  // Count installed upgrades across the park, separately from lifetime
  // purchases (a replaced lot may already have taken upgrades out of play).
  totals['Built lot upgrades'] = ctx.db.select({
    value: sql<number>`coalesce(sum(max(0, ${lots.level} - 1)), 0)`,
  }).from(lots).where(eq(lots.userId, target)).get()!.value;
  totals['Pending timers'] = rows(schema.timers,
    and(eq(schema.timers.userId, target), isNull(schema.timers.handledAt)));
  totals['Battle attempts'] = ctx.db.select({ value: sql<number>`coalesce(sum(${battleProgress.attempts}), 0)` })
    .from(battleProgress).where(eq(battleProgress.userId, target)).get()!.value;
  totals['Battle stars'] = ctx.db.select({ value: sql<number>`coalesce(sum(${battleProgress.stars}), 0)` })
    .from(battleProgress).where(eq(battleProgress.userId, target)).get()!.value;
  totals['Season badges'] = rows(seasonProgress,
    and(eq(seasonProgress.userId, target), isNotNull(seasonProgress.badgeAt)));
  const practice = schema.practiceCooldowns;
  totals['Practice cooldowns'] = rows(practice, and(gt(practice.until, ctx.now()),
    or(eq(practice.challengerId, target), eq(practice.defenderId, target))));
  totals['Duel results'] = rows(duels, or(eq(duels.challengerId, target), eq(duels.defenderId, target)))
    + rows(personalDuelResults, eq(personalDuelResults.userId, target));
  // A pending row can outlive its lock. Measure both totals at the same instant.
  const now = ctx.now();
  totals['Outgoing offers used (24h)'] = outgoingOffersUsed(ctx, target, now);
  totals['Pending offers'] = rows(trades, and(eq(trades.status, 'pending'), gt(trades.createdAt, now - TRADE_EXPIRY_MS),
    or(eq(trades.fromUser, target), eq(trades.toUser, target))));
  // Empty boards and Hub markers have a zero target. They are not quests.
  const q = schema.dailyQuests;
  const issued = and(eq(q.userId, target), gt(q.target, 0));
  totals['Daily quests'] = rows(q, issued);
  totals['Claimed daily quests'] = rows(q, and(issued, isNotNull(q.claimedAt)));
  for (const [label, table] of [
    ['Achievements', schema.achievementClaims], ['Attendance rewards', schema.attendanceClaims],
    ['Season rewards', schema.seasonClaims], ['Saved chest dates', schema.questChestDates],
    ['Expeditions', schema.expeditions], ['Pairings', schema.breedings],
  ] as const) totals[label] = rows(table, eq(table.userId, target));
  return totals;
}

export function recordOwnerAction(ctx: Ctx, userId: string, action: Entry['action'],
  facts: Totals, before?: Totals) {
  const changes: Entry['changes'] = { ...facts };
  if (before && action !== 'fast-forward') {
    const after = ownerTotals(ctx, userId, action);
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      const from = before[key] ?? 0;
      const to = after[key] ?? 0;
      if (from !== to) changes[key] = [from, to];
    }
  }
  ctx.db.insert(ownerActions).values({ userId, role: 'owner', action, createdAt: ctx.now(), changes }).run();
}
