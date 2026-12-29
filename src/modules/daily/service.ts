import { createHash } from 'node:crypto';
import { and, count, eq, gt, lt, ne, or } from 'drizzle-orm';
import { schema } from '../../core/db/index.js';
import type { Ctx } from '../../core/context.js';
import { dayKeyUTC, DAY_MS, currentHunger, escapeAt } from '../../core/clock.js';
import { hasLaterHubVisit, HUB_VISIT_SLOT, readStat, readStats, type StatId } from '../../core/stats.js';
import { CHURN_STATS, chestFor, type QuestDef, type QuestRequirement, type ChestDef } from '../../data/quests.js';
import { ACHIEVEMENTS, TIER_REWARDS, type AchievementTrack } from '../../data/achievements.js';
import { mulberry32, hashSeed, shuffle } from '../../core/rolls.js';
import { parkControlKey } from '../park/control-key.js';
import { capHours, toClockDinos } from '../park/service.js';
import { RARITY } from '../../data/rarity.js';
import { legacyQuestTerms } from '../../data/legacy-quest-terms.js';
import { dailyQuestPool } from './quest-pool.js';
import { getSpecies } from '../../data/species/index.js';
import { modProduct } from '../../data/traits.js';
import { foodsForDiet, type FoodId } from '../../data/foods.js';
import { REGULAR_MEAL_MAX } from '../../data/care.js';
import { feedCostFor } from '../care/service.js';
import { foodPriceAt } from '../shop/service.js';

function pickBoard(pool: QuestDef[], rng: () => number): QuestDef[] {
  const byStat = new Map<StatId, QuestDef[]>();
  for (const q of pool) byStat.set(q.stat, [...(byStat.get(q.stat) ?? []), q]);
  const board: QuestDef[] = []; let churn = 0, food = 0;
  for (const stat of shuffle([...byStat.keys()], rng)) {
    if (board.length === 3) break;
    if (CHURN_STATS.includes(stat) && churn >= 1) continue;
    let defs = byStat.get(stat)!;
    if (food >= 1) defs = defs.filter((d) => !d.rewards.food);
    if (!defs.length) continue;
    const def = defs[Math.floor(rng() * defs.length)];
    board.push(def);
    if (CHURN_STATS.includes(stat)) churn++;
    if (def.rewards.food) food++;
  }
  if (board.length === 3 || board.length === byStat.size) return board;
  // A food-paying expedition can crowd out an incubation even when another
  // expedition reward would fit. Keep full seeded draws; repair only short ones.
  const choices = shuffle(pool, rng);
  let best = board;
  function extend(picked: QuestDef[], start: number): void {
    if (picked.length > best.length) best = picked;
    for (let i = start; i < choices.length && best.length < 3; i++) {
      const def = choices[i];
      if (picked.some(q => q.stat === def.stat || (q.rewards.food && def.rewards.food)
        || (CHURN_STATS.includes(q.stat) && CHURN_STATS.includes(def.stat)))) continue;
      extend([...picked, def], i + 1);
    }
  }
  extend([], 0);
  return best;
}

// A rough SIZING INPUT, not a live estimate or a ceiling: unlike accruedIncome
// (src/core/clock.ts) it deliberately ignores comfort, paddock fit (enrichment
// included), facility income bonuses, and the day's event multiplier, summing only
// each assigned, non-escaped dino's flat rarity rate (with its income trait modifier)
// over the user's cap hours. Real accrued income routinely runs well above this
// figure, not below it: facilityBonusPct alone reaches +32% and Heat Wave's
// incomeMultAt reaches 1.20, a combined 1.584x this number even before enrichment's
// own income bonus stacks on top. The looseness is harmless because rollDailyQuests
// only feeds this into a clamp — the half-day-income quest target is
// max(500, min(50_000, capacity / 2)) — so it only needs to land somewhere sane
// inside that range, never to bound the real number from above.
export function dailyEarningCapacity(ctx: Ctx, userId: string): number {
  const lots = ctx.db.select().from(schema.lots).where(eq(schema.lots.userId, userId)).all();
  const dinos = ctx.db.select().from(schema.dinos).where(eq(schema.dinos.userId, userId)).all();
  const hourly = dinos.reduce((sum, d) => {
    if (d.lotId == null || d.escapedAt !== null) return sum;
    return sum + RARITY[getSpecies(d.speciesId).rarity].incomePerHr * modProduct(d.traits, 'income');
  }, 0);
  return hourly * capHours(lots);
}

const EMPTY_BOARD = '__empty_board';
const PROTECTED_BOARD = '__protected_empty_board';
const PENDING_HUB_VISIT = '__pending_hub_visit';

function protectedYesterday(ctx: Ctx, userId: string, now: number): boolean {
  return Boolean(ctx.db.select({ id: schema.dailyQuests.id }).from(schema.dailyQuests).where(and(
    eq(schema.dailyQuests.userId, userId), eq(schema.dailyQuests.dayKey, dayKeyUTC(now - DAY_MS)),
    eq(schema.dailyQuests.questId, PROTECTED_BOARD))).get());
}

// Check module routes for issued quests. Drawing a new board also checks resources,
// timers and rating, which can change normally after a player starts a quest.
function questPaused(ctx: Ctx, owner: string, requirement: QuestRequirement): boolean {
  const flags = ctx.config.modules;
  switch (requirement) {
    case 'income': return !flags.park;
    case 'spare-dinosaurs': return !flags.shop;
    case 'feeding': {
      if (flags.care || flags.park) return false;
      if (!flags.hub) return true;
      // An older private Hub card can feed even outside an escape warning.
      // A new Hub also offers Feed all when this is the quest's only route.
      const now = ctx.now();
      const reset = (Math.floor(now / DAY_MS) + 1) * DAY_MS;
      const { dinos, clockDinos, user } = toClockDinos(ctx, owner);
      const pantry = ctx.economy.getFoodInventory(owner);
      return !dinos.some((d, i) => {
        if (d.lotId === null || d.escapedAt !== null) return false;
        const lastMealTime = Math.min(reset, escapeAt(clockDinos[i]) ?? reset) - 1;
        if (lastMealTime < now || currentHunger(d, lastMealTime) > REGULAR_MEAL_MAX) return false;
        const species = clockDinos[i].species;
        const cost = feedCostFor(species.rarity, d.traits, now);
        return foodsForDiet(species.diet).some(food => {
          const missing = cost - (pantry[food.id] ?? 0);
          return missing <= 0 || (flags.shop && missing * foodPriceAt(food, now) <= user.cash);
        });
      });
    }
    default: return !flags[requirement];
  }
}

export function dailyBoardQuests(ctx: Ctx, owner: string) {
  return questProgress(ctx, owner).map(v => ({ ...v,
    paused: v.row.claimedAt === null && !v.complete && questPaused(ctx, owner, v.def.requirement) }));
}

function canBridgeStreak(ctx: Ctx, userId: string, now: number): boolean {
  const user = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, userId)).get();
  if (!user || user.questStreak <= 0 || dayKeyUTC(user.lastQuestClaimAt) >= dayKeyUTC(now)) return false;
  return dayKeyUTC(user.lastQuestClaimAt) === dayKeyUTC(now - DAY_MS) || protectedYesterday(ctx, userId, now);
}

// The caller holds the writer lock and has checked the relevant private visit.
function protectActiveStreak(ctx: Ctx, userId: string, now: number, slot: number): boolean {
  if (!canBridgeStreak(ctx, userId, now)) return false;
  const dayKey = dayKeyUTC(now);
  ctx.db.insert(schema.dailyQuests).values({ userId, dayKey, slot, questId: PROTECTED_BOARD, baseline: 0, target: 0 })
    .onConflictDoUpdate({ target: [schema.dailyQuests.userId, schema.dailyQuests.dayKey, schema.dailyQuests.slot],
      set: { questId: PROTECTED_BOARD } }).run();
  return true;
}

// The Hub validates the owner's park in the same transaction. Credit the UTC
// date of the interaction even if Discord dispatch crosses midnight.
export function protectPausedHubVisit(ctx: Ctx, owner: string, issuedAt: number): string | undefined {
  if (ctx.config.modules.daily || !ctx.config.modules.hub) return;
  const now = ctx.now();
  const day = dayKeyUTC(issuedAt);
  // Discord can already be on the next UTC day when the host is just
  // behind midnight. This establishes a visit date, never a payout.
  if (day > dayKeyUTC(now + DAY_MS) || day < dayKeyUTC(now - DAY_MS)) return;
  const nextDay = dayKeyUTC(issuedAt + DAY_MS);
  const q = schema.dailyQuests;
  if (ctx.db.select({ id: q.id }).from(q).where(and(eq(q.userId, owner), gt(q.dayKey, nextDay))).get()) return;
  // Remember a later visit even without a streak so a clock correction
  // cannot resurrect yesterday's quests. Keep the continuity markers.
  ctx.db.delete(q).where(and(eq(q.userId, owner), lt(q.dayKey, day), gt(q.slot, -1))).run();
  // A delayed visit for yesterday may still need the protected day
  // before it as a bridge. Older provisional visits cannot help.
  ctx.db.delete(q).where(and(eq(q.userId, owner), eq(q.slot, HUB_VISIT_SLOT), lt(q.dayKey, dayKeyUTC(issuedAt - DAY_MS)),
    or(lt(q.dayKey, dayKeyUTC(issuedAt - 2 * DAY_MS)), ne(q.questId, PROTECTED_BOARD)))).run();
  if (!protectActiveStreak(ctx, owner, issuedAt, HUB_VISIT_SLOT)) {
    // A provisional visit pays nothing. Only an eligible earlier visit
    // arriving out of order can promote it to streak protection.
    ctx.db.insert(q).values({ userId: owner, dayKey: day, slot: HUB_VISIT_SLOT, questId: PENDING_HUB_VISIT, baseline: 0, target: 0 })
      .onConflictDoNothing().run();
    return;
  }
  const promoted = ctx.db.update(q).set({ questId: PROTECTED_BOARD }).where(and(eq(q.userId, owner), eq(q.slot, HUB_VISIT_SLOT),
    eq(q.dayKey, nextDay), eq(q.questId, PENDING_HUB_VISIT))).run();
  return promoted.changes ? `${day} and ${nextDay}` : day;
}

// A first Hub opening can initialize food ordering after midnight before an
// earlier click arrives. Reconcile only an existing pending visit for this
// park. Never open or initialize a park through this exception.
export function reconcileEarlierHubVisit(ctx: Ctx, owner: string, issuedAt: number): string | undefined {
  if (ctx.config.modules.daily || !ctx.config.modules.hub || !Number.isSafeInteger(issuedAt)) return;
  const now = ctx.now();
  const day = dayKeyUTC(issuedAt);
  if (day < dayKeyUTC(now - DAY_MS) || day > dayKeyUTC(now)) return;
  const q = schema.dailyQuests;
  const pending = ctx.db.select({ id: q.id }).from(q).where(and(eq(q.userId, owner), eq(q.dayKey, dayKeyUTC(issuedAt + DAY_MS)),
    eq(q.slot, HUB_VISIT_SLOT), eq(q.questId, PENDING_HUB_VISIT))).get();
  if (!pending) return;
  const park = ctx.db.select({ createdAt: schema.users.createdAt, opened: schema.users.hubOpenedAt })
    .from(schema.users).where(eq(schema.users.discordId, owner)).get();
  const clock = ctx.db.select({ removed: schema.foodOrderClock.lastLifecycleAt }).from(schema.foodOrderClock).get();
  if (!park || park.opened == null || issuedAt < park.createdAt || issuedAt >= park.opened
    || (clock?.removed != null && issuedAt <= clock.removed)) return;
  return protectPausedHubVisit({ ...ctx, now: () => now }, owner, issuedAt);
}

// Hold the writer lock through the UTC day selection, board draw, earned-reward check and protection marker.
export function openDailyBoard(ctx: Ctx, userId: string) {
  return ctx.db.transaction(() => {
    const now = ctx.now();
    const atOpen = { ...ctx, now: () => now };
    const drawn = rollDailyQuests(atOpen, userId);
    const dayKey = dayKeyUTC(now);
    if (!drawn || !currentQuestDay(ctx, userId, dayKey)) return { quests: [], protectedStreak: false };
    const quests = dailyBoardQuests(atOpen, userId);
    const markers = ctx.db.select({ questId: schema.dailyQuests.questId }).from(schema.dailyQuests).where(and(
      eq(schema.dailyQuests.userId, userId), eq(schema.dailyQuests.dayKey, dayKey), lt(schema.dailyQuests.slot, 0))).all();
    if (markers.some(m => m.questId === PROTECTED_BOARD)) return { quests, protectedStreak: true };
    const allPaused = quests.length > 0 && quests.every(q => q.paused);
    if (!markers.some(m => m.questId === EMPTY_BOARD) && !allPaused) return { quests, protectedStreak: false };
    return { quests, protectedStreak: protectActiveStreak(ctx, userId, now, -1) };
  }, { behavior: 'immediate' });
}

export function rollDailyQuests(ctx: Ctx, userId: string): boolean {
  const now = ctx.now();
  const dayKey = dayKeyUTC(now);
  const today = and(eq(schema.dailyQuests.userId, userId), eq(schema.dailyQuests.dayKey, dayKey), ne(schema.dailyQuests.slot, HUB_VISIT_SLOT));
  const alreadyDrawn = () => ctx.db.select({ slot: schema.dailyQuests.slot }).from(schema.dailyQuests).where(today).get();
  if (alreadyDrawn()) return true;
  return ctx.db.transaction(() => {
    if (alreadyDrawn()) return true;
    // A delayed pre-dispatch hook can carry a timestamp from before midnight.
    if (ctx.db.select({ id: schema.dailyQuests.id }).from(schema.dailyQuests).where(and(
      eq(schema.dailyQuests.userId, userId), gt(schema.dailyQuests.dayKey, dayKey))).get()) return false;
    const user = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, userId)).get();
    if (!user) return false;
    const rng = mulberry32(hashSeed(`${userId}:${dayKey}`));
    const incomeTarget = ctx.config.modules.park
      ? Math.max(500, Math.min(50_000, Math.round(dailyEarningCapacity(ctx, userId) / 2))) : 500;
    const board = pickBoard(dailyQuestPool({ ...ctx, now: () => now }, user, incomeTarget), rng);
    ctx.db.delete(schema.dailyQuests).where(and(eq(schema.dailyQuests.userId, userId), lt(schema.dailyQuests.dayKey, dayKey),
      or(lt(schema.dailyQuests.dayKey, dayKeyUTC(now - 2 * DAY_MS)), ne(schema.dailyQuests.questId, PROTECTED_BOARD)))).run();
    if (!board.length) {
      // Reserve even a zero-task draw. These non-quest IDs have no definition or payout.
      ctx.db.insert(schema.dailyQuests).values({ userId, dayKey, slot: -1, questId: EMPTY_BOARD, baseline: 0, target: 0 }).run();
    }
    board.forEach((def, slot) => {
      const target = def.target === 'half-day-income' ? incomeTarget : def.target;
      ctx.db.insert(schema.dailyQuests)
        .values({ userId, dayKey, slot, questId: def.id, issuedDefinition: def, baseline: readStat(ctx, userId, def.stat), target })
        .onConflictDoNothing().run();
    });
    return true;
  }, { behavior: 'immediate' });
}

export interface QuestView {
  row: typeof schema.dailyQuests.$inferSelect; def: QuestDef; progress: number; complete: boolean;
}

// Empty-board markers and unrecognized pre-migration rows have no issued terms.
export function questProgress(ctx: Ctx, userId: string): QuestView[] {
  return ctx.db.transaction(() => {
    const dayKey = dayKeyUTC(ctx.now());
    return currentQuestDay(ctx, userId, dayKey) ? readQuestRows(ctx, userId, dayKey) : [];
  });
}

function readQuestRows(ctx: Ctx, userId: string, dayKey: string): QuestView[] {
  const rows = ctx.db.select().from(schema.dailyQuests)
    .where(and(eq(schema.dailyQuests.userId, userId), eq(schema.dailyQuests.dayKey, dayKey))).all();
  const stats = readStats(ctx, userId);
  const out: QuestView[] = [];
  for (const row of rows) {
    const def = row.issuedDefinition ?? legacyQuestTerms(row.questId);
    if (!def) continue;
    const current = stats[def.stat] ?? 0;
    const progress = Math.max(0, Math.min(row.target, current - row.baseline));
    out.push({ row, def, progress, complete: progress >= row.target });
  }
  return out;
}

// Include every issued row, even after a partial payout. Progress and
// paused baselines can change without replacing the board. Keep internal
// row numbers out of Discord and stay within its 100-character limit.
export function questClaimId(owner: string, park: string, quests: QuestView[], daily: boolean): string {
  const ids = quests.map(q => q.row.id).sort((a, b) => a - b);
  const key = createHash('sha256').update(JSON.stringify([park, ids])).digest('base64url').slice(0, 22);
  return `${daily ? 'daily:claim' : 'hubdaily'}:${owner}:${quests[0].row.dayKey}:${key}`;
}

interface QuestCard {
  customId: string;
  clickedAt: number;
  prepareAction?: (at?: number) => Ctx;
}

export interface ClaimResult {
  claimed: QuestView[];
  rewards: { cash: number; shards: number; foods: Partial<Record<FoodId, number>> };
  chest: (ChestDef & { claimDays: number }) | null;
  streak: number;
  bestStreak: number;
  claimDays: number;
  ticked: boolean;
}

// A Discord timestamp on a later day proves the host's board has expired.
// A delayed interaction from yesterday can still show today's live board.
export function questClockBehind(issuedAt: number, now: number): boolean {
  return !Number.isSafeInteger(issuedAt) || Math.floor(issuedAt / DAY_MS) > Math.floor(now / DAY_MS);
}

// A corrected clock may point to a retained board after a newer board or paid day exists.
function currentQuestDay(ctx: Ctx, userId: string, day: string): boolean {
  const q = schema.dailyQuests;
  const user = ctx.db.select({ paidAt: schema.users.lastQuestClaimAt }).from(schema.users).where(eq(schema.users.discordId, userId)).get();
  return !!user && (user.paidAt <= 0 || dayKeyUTC(user.paidAt) <= day)
    && !ctx.db.select({ id: q.id }).from(q).where(and(eq(q.userId, userId), gt(q.dayKey, day))).get();
}

// Bind Discord clicks to today's issued board under the same lock as the payout.
// A stale click must never draw a board or change the player's streak.
export function claimQuests(ctx: Ctx, userId: string): ClaimResult;
export function claimQuests(ctx: Ctx, userId: string, card: QuestCard): ClaimResult | null;
export function claimQuests(ctx: Ctx, userId: string, card?: QuestCard): ClaimResult | null {
  return ctx.db.transaction(() => {
    const now = ctx.now();
    const dayKey = dayKeyUTC(now);
    const quests = readQuestRows(ctx, userId, dayKey);
    if (card) {
      // Discord dates the click, the writer dates the payment. Both must
      // still be on the issued day, even if the host clock stepped back.
      if (!Number.isSafeInteger(card.clickedAt) || Math.floor(card.clickedAt / DAY_MS) !== Math.floor(now / DAY_MS)) return null;
      const park = parkControlKey(ctx, userId);
      const { daily, hub } = ctx.config.modules;
      if (!park || !quests.length || (!daily && !hub) || !currentQuestDay(ctx, userId, dayKey)
        || card.customId !== questClaimId(userId, park, quests, daily)) return null;
      // A stale click must not roll a new board or update a replacement park.
      card.prepareAction?.(now);
    }
    const claimable = quests.filter(v => v.row.claimedAt === null && v.complete);
    const user = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, userId)).get()!;
    // A later paused Hub visit proves this board already expired, even if
    // Daily reopened after the host clock moved backward.
    const laterVisit = !card && hasLaterHubVisit(ctx, userId, dayKey);
    if (!claimable.length || laterVisit)
      return { claimed: [], rewards: { cash: 0, shards: 0, foods: {} }, chest: null, streak: user.questStreak,
        bestStreak: user.questStreakBest, claimDays: user.questChestDays, ticked: false };

    const rewards = { cash: 0, shards: 0, foods: {} as Partial<Record<FoodId, number>> };
    for (const v of claimable) {
      rewards.cash += v.def.rewards.cash;
      rewards.shards += v.def.rewards.shards ?? 0;
      if (v.def.rewards.food) {
        const { foodId, qty } = v.def.rewards.food;
        rewards.foods[foodId] = (rewards.foods[foodId] ?? 0) + qty;
      }
    }

    // dayKey comparison, never an elapsed-ms window: two claims on adjacent calendar days
    // more than 24h apart (e.g. day1 09:00 -> day2 10:00) must still tick as consecutive.
    const lastKey = user.lastQuestClaimAt > 0 ? dayKeyUTC(user.lastQuestClaimAt) : null;
    const ticked = lastKey !== dayKey;
    const streak = !ticked ? user.questStreak
      : lastKey === dayKeyUTC(now - DAY_MS) || protectedYesterday(ctx, userId, now) ? user.questStreak + 1 : 1;
    const newChestDay = ctx.db.insert(schema.questChestDates).values({ userId, dayKey })
      .onConflictDoNothing().run().changes === 1;
    const claimDays = user.questChestDays + (newChestDay ? 1 : 0);
    const chestDef = newChestDay ? chestFor(claimDays) : null;

    ctx.economy.apply(userId, rewards, 'quest:daily', now);
    for (const v of claimable) {
      ctx.db.update(schema.dailyQuests).set({ claimedAt: now })
        .where(eq(schema.dailyQuests.id, v.row.id)).run();
    }
    if (chestDef) {
      ctx.economy.apply(userId, { cash: chestDef.cash, shards: chestDef.shards }, 'quest:chest', now);
      if (chestDef.eggRarity) {
        ctx.db.insert(schema.eggs).values({
          userId, rarity: chestDef.eggRarity, speciesId: null, source: 'quest', obtainedAt: now,
        }).run();
      }
    }
    const bestStreak = Math.max(user.questStreakBest, streak);
    ctx.db.update(schema.users).set({
      questStreak: streak,
      questStreakBest: bestStreak,
      questChestDays: claimDays,
      lastQuestClaimAt: now,
    }).where(eq(schema.users.discordId, userId)).run();
    return { claimed: claimable, rewards, chest: chestDef ? { ...chestDef, claimDays } : null, streak, bestStreak, claimDays, ticked };
  }, { behavior: 'immediate' });
}

export interface TrackView {
  def: AchievementTrack; value: number; tierProgress: number[]; claimedTiers: Set<number>; claimable: number[];
}

// Tier state is derived. Each tier needs its threshold met and no claim row for (userId, trackId,
// tier) yet — same philosophy as quest progress and escrow locks elsewhere in this
// file. Tier indices are 0-based, aligned with `tiers[i]`/`TIER_REWARDS[i]`/
// `TIER_NAMES[i]` everywhere a tier index is consumed. Batches with one readStats
// call and one claims query, never a per-track or per-tier query.
export function achievementsView(ctx: Ctx, userId: string, knownLotCount?: number): TrackView[] {
  const lotCount = knownLotCount ?? ctx.db.select({ n: count() }).from(schema.lots)
    .where(eq(schema.lots.userId, userId)).get()!.n;
  const stats = readStats(ctx, userId);
  const claims = ctx.db.select().from(schema.achievementClaims)
    .where(eq(schema.achievementClaims.userId, userId)).all();
  const claimedByTrack = new Map<string, Set<number>>();
  for (const c of claims) {
    if (!claimedByTrack.has(c.trackId)) claimedByTrack.set(c.trackId, new Set());
    claimedByTrack.get(c.trackId)!.add(c.tier);
  }
  return ACHIEVEMENTS.map((def) => {
    const value = stats[def.stat] ?? 0;
    // The starter paddock occupies a lot without earning paid construction credit.
    const tierProgress = def.tiers.map((_, tier) =>
      def.id === 'lots_built' && tier === 3 ? Math.max(value, lotCount) : value);
    const claimedTiers = claimedByTrack.get(def.id) ?? new Set<number>();
    const claimable = def.tiers
      .map((threshold, tier) => ({ threshold, tier }))
      .filter(({ threshold, tier }) => tierProgress[tier] >= threshold && !claimedTiers.has(tier))
      .map(({ tier }) => tier);
    return { def, value, tierProgress, claimedTiers, claimable };
  });
}

export function achievementClaimId(userId: string, park: string): string {
  return `ach:redeem:${userId}:${park}`;
}

interface AchievementClaim {
  claimed: Array<{ trackId: string; tier: number }>;
  cash: number;
  shards: number;
}

type AchievementCard = Pick<QuestCard, 'customId' | 'prepareAction'>;

// Pays every claimable tier across every track in ONE transaction with a single
// summed economy.apply — never one apply per tier or per track, so 'quest:achievements'
// tx_log stays exactly one row per claim-all regardless of how many tiers it covers.
// An empty claim writes no reward: no economy.apply, no claim rows, no tx_log entry.
export function claimAchievements(ctx: Ctx, userId: string): AchievementClaim;
export function claimAchievements(ctx: Ctx, userId: string, card: AchievementCard): AchievementClaim | null;
export function claimAchievements(ctx: Ctx, userId: string, card?: AchievementCard): AchievementClaim | null {
  return ctx.db.transaction(() => {
    const now = ctx.now();
    // Lifetime rewards follow the park across days. Resolve the complete set
    // under the payout lock, even if more tiers opened since the preview.
    if (card) {
      const park = parkControlKey(ctx, userId);
      if (!park || card.customId !== achievementClaimId(userId, park)) return null;
    }
    const claimed = achievementsView(ctx, userId)
      .flatMap((v) => v.claimable.map((tier) => ({ trackId: v.def.id, tier })));
    // A valid visit still opens today's quests and season, even with no payout.
    card?.prepareAction?.(now);
    if (!claimed.length) return { claimed: [], cash: 0, shards: 0 };

    const cash = claimed.reduce((sum, c) => sum + TIER_REWARDS[c.tier].cash, 0);
    const shards = claimed.reduce((sum, c) => sum + TIER_REWARDS[c.tier].shards, 0);
    ctx.economy.apply(userId, { cash, shards }, 'quest:achievements', now);
    for (const c of claimed) {
      ctx.db.insert(schema.achievementClaims)
        .values({ userId, trackId: c.trackId, tier: c.tier, claimedAt: now }).run();
    }
    return { claimed, cash, shards };
  }, { behavior: 'immediate' });
}

// Counts CLAIMED tiers, not claimable ones — the park badge shows progress already
// banked, not what is currently sitting ready to claim.
export function earnedTierCount(ctx: Ctx, userId: string): number {
  return ctx.db.select().from(schema.achievementClaims)
    .where(eq(schema.achievementClaims.userId, userId)).all().length;
}
