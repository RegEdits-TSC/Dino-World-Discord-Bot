import { InsufficientFundsError } from '../../core/economy.js';
import { logger } from '../../core/logger.js';
import { randomUUID } from 'node:crypto';
import { replacementQuote, ReplacementError } from './replacement.js';
import { canOpenMissingPark, ExpiredParkOpening, parkControlKey } from './control-key.js';
import { eq, and, isNull } from 'drizzle-orm';
import { schema } from '../../core/db/index.js';
import type { Ctx } from '../../core/context.js';
import { escapeAt, ESCAPE_WARN_MS, type ClockDino } from '../../core/clock.js';
import { FACILITIES } from '../../data/facilities.js';
import { PADDOCKS } from '../../data/paddocks.js';
import { lotSlots, nextLotSlot } from '../../data/progression.js';
import { STARTER_FOOD } from '../../data/foods.js';
import { recomputeRating } from './rating.js';
import { facilityLevel, levelValue, type Lot, type User } from './clock-state.js';
import { withIncomeChange } from './income.js';
export { capHours, facilityBonusPct, facilityLevel, levelValue, toClockDinos, type User, type Lot } from './clock-state.js';
export { collectIncome, pendingIncome } from './income.js';
import { track } from '../../core/stats.js';
import { rollDailyQuests } from '../daily/service.js';
import { rollSeason } from '../daily/season.js';

export const BASE_LOT_SLOTS = 3;
// A paddock has no FACILITIES entry and PaddockDef (src/data/types.ts) carries no maxLevel
// field, so this is the paddock cap's ONLY definition. maxLevelFor is the single resolver:
// the charge (upgradeLot), the /upgrade autocomplete label, the Lots-tab upgradable filter
// and the failure message all read it, which is what stops them disagreeing — the same rule
// upgradeCostFor states for the price a few lines below.
export const PADDOCK_MAX_LEVEL = 4;
export function maxLevelFor(kind: string): number {
  return FACILITIES[kind]?.maxLevel ?? PADDOCK_MAX_LEVEL;
}
export class LotLimitError extends Error {}
export class BuildQuoteError extends Error {}
export class UnknownKindError extends Error {}
// Carries the facility's display name as its message so /build can name it in the reply.
// LotLimitError has no message, which is why its text is hardcoded at the call site.
export class DuplicateFacilityError extends Error {}
/**
 * Thrown when a caller's `expectedLevel` no longer matches the stored row — a menu option
 * or button minted at one level being redeemed against another. Carries both levels so the
 * handler can name them without a second read.
 */
export class StaleLevelError extends Error {
  constructor(readonly expected: number, readonly actual: number) {
    super(`expected level ${expected}, found ${actual}`);
  }
}

export function getOrCreateUser(ctx: Ctx, userId: string, displayName: string): User {
  const existing = ctx.db.select().from(schema.users)
    .where(eq(schema.users.discordId, userId)).get();
  if (existing) return existing;
  return ctx.db.transaction(() => {
    const clock = ctx.db.select().from(schema.foodOrderClock).where(eq(schema.foodOrderClock.id, 1)).get();
    const request = ctx.parkRequest;
    if (request && !canOpenMissingPark(clock, request.issuedAt)) {
      throw new ExpiredParkOpening();
    }
    ctx.db.delete(schema.accountDeletionRequests).where(eq(schema.accountDeletionRequests.userId, userId)).run();
    const u = ctx.db.insert(schema.users).values({
      // A delayed Hub opening may have been issued before a private first-egg quote.
      eggRetiredThrough: clock?.latestEggAt,
      fightThrough: clock?.retiredFightAt,
      discordId: userId, parkInstance: randomUUID(), starterPaddock: 'awaiting_hatch', displayName, lastCollectAt: ctx.now(), createdAt: ctx.now(),
    }).returning().get();
    for (const [foodId, qty] of Object.entries(STARTER_FOOD)) {
      ctx.db.insert(schema.foodInventory).values({ userId, foodId, qty }).run();
    }
    ctx.preparePlayerProgress?.(ctx, userId);
    return u;
  }, { behavior: 'immediate' });
}

export function currentHubRequest(ctx: Ctx, userId: string, issuedAt: number, opening: boolean): boolean {
  if (!Number.isSafeInteger(issuedAt)) return false;
  const park = ctx.db.select({ openedAt: schema.users.hubOpenedAt }).from(schema.users)
    .where(eq(schema.users.discordId, userId)).get();
  if (park?.openedAt != null) {
    return issuedAt > park.openedAt;
  }
  if (!opening && !park) return false;
  const clock = ctx.db.select().from(schema.foodOrderClock).where(eq(schema.foodOrderClock.id, 1)).get();
  if (!park) return canOpenMissingPark(clock, issuedAt);
  return clock?.lastLifecycleAt == null || issuedAt > clock.lastLifecycleAt;
}

/** Only an explicit Hub opening enables new food orders for a new or reset park. */
export function openParkFromHub(ctx: Ctx, userId: string, displayName: string, issuedAt: number): boolean {
  const opened = ctx.db.transaction(() => {
    if (!currentHubRequest(ctx, userId, issuedAt, true)) return false;
    const park = getOrCreateUser(ctx, userId, displayName);
    if (park.foodOrdersAfter !== null) return true;
    const clock = ctx.db.select().from(schema.foodOrderClock).where(eq(schema.foodOrderClock.id, 1)).get();
    // A food command may already have been delivered before this Hub invocation.
    ctx.db.update(schema.users).set({
      hubOpenedAt: issuedAt, foodOrdersAfter: Math.max(issuedAt, clock?.latestAt ?? 0),
    }).where(and(eq(schema.users.discordId, userId), isNull(schema.users.foodOrdersAfter))).run();
    if (ctx.config.modules.daily) {
      rollDailyQuests(ctx, userId);
      rollSeason(ctx, userId, 'access');
    }
    return true;
  }, { behavior: 'immediate' });
  if (opened) verifyHubOpening(ctx, userId);
  return opened;
}

// The Hub may be nested inside a visit transaction. Only a committed
// opening proves that a later command was issued against this park.
export function verifyHubOpening(ctx: Ctx, userId: string, expectedPark?: string) {
  if (ctx.db.$client.inTransaction) return;
  const u = schema.users;
  try {
    // A delayed reset can reuse the Hub interaction time. Prevent another
    // writer from replacing this opening between the read and the stamp.
    ctx.db.transaction(() => {
      if (expectedPark !== undefined && expectedPark !== parkControlKey(ctx, userId)) return;
      const pending = ctx.db.select({ stamp: u.hubOpenedAt }).from(u)
        .where(and(eq(u.discordId, userId), isNull(u.hubVerifiedAt))).get();
      if (pending?.stamp == null) return;
      const now = ctx.now();
      ctx.db.update(u).set({ hubVerifiedAt: now })
        .where(and(eq(u.discordId, userId), eq(u.hubOpenedAt, pending.stamp), isNull(u.hubVerifiedAt))).run();
    }, { behavior: 'immediate' });
  } catch {
    // The visit already committed. Keep confirmations until a later visit.
    logger.warn('Could not verify Hub opening for one-step purchases');
  }
}

// Returns 0 without a Gene Lab, unlike capHours/incubatorSlots: there is no free
// breeding slot the way every park gets a free incubator.
export function breedingSlots(lots: Lot[]): number {
  return levelValue(FACILITIES.gene_lab.breedingSlots, facilityLevel(lots, 'gene_lab'), 0);
}

// A saved grant competes with a different build only at the permanent cap.
export function finalSlotAlternative(user: User, count: number, kind: string) {
  const saved = user.starterPaddock;
  if (!saved || saved === 'awaiting_hatch' || saved === kind || nextLotSlot(user.ratingHighWater)) return;
  if (count + 1 === lotSlots(user.ratingHighWater)) return saved;
}

interface BuildOptions {
  prepareAction?: (at: number) => Ctx;
  requireFree?: boolean;
  quote?: { count: number; price: number; parkKey: string; warnedDiet?: string };
  replacement?: { lotId: number; key: string };
}
export function buildLot(ctx: Ctx, userId: string, kind: string, options: BuildOptions = {}): Lot {
  // Explicit, even though Task 0a's null-prototype tables already make the old
  // `!paddock && !facility` test sound: CLAUDE.md's rule is that boundaries get
  // validation, and a reader arriving here should see why this is safe without first
  // having to know how the table was constructed.
  if (!Object.hasOwn(PADDOCKS, kind) && !Object.hasOwn(FACILITIES, kind)) throw new UnknownKindError(kind);
  const paddock = PADDOCKS[kind]; const facility = FACILITIES[kind];
  return withIncomeChange(ctx, [userId], now => {
    const lots = ctx.db.select().from(schema.lots)
      .where(eq(schema.lots.userId, userId)).all();
    // One facility per kind. capHours/incubatorSlots/facilityBonusPct each resolve a kind
    // to its best row, so a second one costs cash and changes nothing. Paddocks are exempt:
    // building more of one kind IS the capacity progression.
    // Checked before the slot cap: with 3 base slots and 4 facility kinds a player who owns
    // all four is already capped, and naming the facility is the more actionable message.
    const replacement = options.replacement && replacementQuote(ctx, userId, kind, options.replacement.lotId);
    if (replacement && replacement.key !== options.replacement?.key) {
      throw new ReplacementError('The quoted paddock or facility terms changed. Open a new preview with `/build`.');
    }
    if (facility && lots.some((l) => l.kind === kind)) throw new DuplicateFacilityError(facility.name);
    const user = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, userId)).get();
    if (!user) throw new BuildQuoteError('This park is no longer available.');
    const free = Boolean(paddock) && user.starterPaddock === kind;
    const cost = free ? 0 : (paddock ?? facility!).buildCost;
    const quote = options.quote;
    if (quote && lots.length !== quote.count) {
      throw new BuildQuoteError(`Your park has ${lots.length} lot${lots.length === 1 ? '' : 's'} now, not ${quote.count} — open \`/park view\` again to build.`);
    }
    if ((options.requireFree || quote?.price === 0) && !free) throw new BuildQuoteError('This free paddock is no longer available.');
    if (quote && quote.price !== cost) throw new BuildQuoteError(free
      ? 'Your matching paddock is now free. Open the Lots tab for a fresh quote.'
      : 'The price changed. Open the Lots tab for a fresh quote.');
    if (quote && parkControlKey(ctx, userId) !== quote.parkKey) throw new BuildQuoteError('Your park changed. Open the Lots tab for a fresh quote.');
    if (!replacement && lots.length >= lotSlots(user.ratingHighWater)) throw new LotLimitError();
    if (quote) {
      const other = finalSlotAlternative(user, lots.length, kind);
      if ((other ? PADDOCKS[other].diet : undefined) !== quote.warnedDiet) {
        throw new BuildQuoteError('Your free paddock options changed. Open the Lots tab for a fresh quote.');
      }
    }
    // The writer holds this balance through the debit. A refused charge must
    // not arm the router's progress refresh after the transaction rolls back.
    if (user.cash < cost) throw new InsufficientFundsError('cash', cost, user.cash);
    // Keep the prepared context so track can retry an interrupted board draw before counting.
    const progress = options.prepareAction?.(now) ?? ctx;
    // Charge + insert must be atomic: EconomyService.apply commits its own transaction,
    // so without this outer transaction a failed insert after a successful charge would
    // leave the user debited with no lot to show for it.
    if (replacement) {
      const old = replacement.source;
      ctx.db.delete(schema.lots).where(eq(schema.lots.id, old.id)).run();
      ctx.economy.apply(userId, { cash: -cost }, `replace-lot:${old.id}:${old.kind}:${old.level}:${old.decor.length}:${kind}`, now);
    } else if (free) {
      ctx.db.update(schema.users).set({ starterPaddock: null }).where(eq(schema.users.discordId, userId)).run();
    } else {
      ctx.economy.apply(userId, { cash: -cost }, `build:${kind}`, now);
    }
    const built = ctx.db.insert(schema.lots).values({
      userId, type: paddock ? 'paddock' : 'facility', kind,
      name: paddock ? paddock.name : facility!.name,
    }).returning().get();
    if (!free) track({ ...progress, now: () => now }, userId, 'lots_built', 1);
    recomputeRating(ctx, userId);
    return built;
  });
}

/**
 * Cost to take `kind` from `level` to `level + 1`. One helper so the autocomplete label,
 * the failure message and the actual charge cannot disagree — the same rule the shop's
 * price helpers follow. Bounds-guarded through levelValue for the same reason capHours is.
 */
export function upgradeCostFor(kind: string, level: number): number {
  const def = FACILITIES[kind];
  if (def) return levelValue(def.upgradeCosts, level, def.upgradeCosts[def.upgradeCosts.length - 1] ?? 0);
  return Math.round(PADDOCKS[kind].buildCost * 2.5 ** level);
}

/**
 * `expectedLevel` is REQUIRED, never optional — the same rule as hungerAt(…, drainMs),
 * feedCostFor(now) and energyCostFor(now). A default would let a call site silently charge
 * whatever the current level costs against a price the player read at an older one, which
 * is the park:landmark:buy incident. upgradeCostFor is a pure function of (kind, level) and
 * paddock cost is buildCost * 2.5 ** level, so a stale anchor charges the NEXT rung's
 * price: measured worst case is a hatchery_lab label reading 25,000 against a charge of
 * 2,250,000, 90x.
 *
 * Player confirmations carry the displayed price, park key and expected level.
 * Recheck them together with the debit so a stale quote cannot buy a different upgrade.
 *
 * Check ownership before level and level before the cap, so a
 * stale anchor on a now-maxed lot reports staleness rather than "Already max level", which
 * would name the wrong problem.
 */
export function upgradeLot(ctx: Ctx, userId: string, lotId: number, expectedLevel: number,
  quote?: { price: number; parkKey: string }, prepareAction?: (at: number) => Ctx): Lot {
  return withIncomeChange(ctx, [userId], now => {
    const lot = ctx.db.select().from(schema.lots)
      .where(and(eq(schema.lots.id, lotId), eq(schema.lots.userId, userId))).get();
    if (!lot) throw new UnknownKindError(String(lotId));
    if (lot.level !== expectedLevel) throw new StaleLevelError(expectedLevel, lot.level);
    const maxLevel = maxLevelFor(lot.kind);
    if (lot.level >= maxLevel) throw new LotLimitError();
    const cost = upgradeCostFor(lot.kind, lot.level);
    // An open Lots card can outlive a price update or park reset.
    if (quote && (quote.price !== cost || quote.parkKey !== parkControlKey(ctx, userId))) {
      throw new BuildQuoteError('The price or park changed. Open the Lots tab for a fresh quote.');
    }
    const user = ctx.db.select({ cash: schema.users.cash }).from(schema.users).where(eq(schema.users.discordId, userId)).get();
    if (!user) throw new BuildQuoteError('This park is no longer available.');
    if (user.cash < cost) throw new InsufficientFundsError('cash', cost, user.cash);
    const progress = prepareAction?.(now) ?? ctx;
    // See buildLot: charge + level bump must be atomic against a failed update.
    ctx.economy.apply(userId, { cash: -cost }, `upgrade:${lot.kind}:${lot.level + 1}`, now);
    const bumped = ctx.db.update(schema.lots).set({ level: lot.level + 1 })
      .where(eq(schema.lots.id, lotId)).returning().get();
    track({ ...progress, now: () => now }, userId, 'lots_upgraded', 1);
    recomputeRating(ctx, userId);
    return bumped;
  });
}

/**
 * Counts DISTINCT dinos needing attention — at risk of escape or in the wrong habitat — as
 * a single pass over clockDinos, never a sum of the two predicates: a dino can trip both (an
 * off-diet paddock is paddockFit 0.5, which is exactly what pulls escapeAt into the warning
 * window), and summing them separately would double-count it.
 *
 * The one shared definition for the /park view command's own execute path
 * (src/modules/park/index.ts), `renderTab`'s Park tab (same file) and `visitPayload`
 * (src/modules/park/visit.ts), so a park's attention marker reads the same number no
 * matter which of the three rendered it. The latter two disagreed before this existed
 * (visitPayload counted escaped dinos only) — exactly the kind of two-copies-drifting
 * defect this repo already paid a fix round for once. Do not inline a copy of this filter
 * anywhere; import this instead.
 */
export function needsAttentionCount(clockDinos: ClockDino[], nowMs: number): number {
  return clockDinos.filter((c) => {
    if (c.escapedAt !== null) return false;
    const e = escapeAt(c);
    const atRisk = e !== null && e - nowMs <= ESCAPE_WARN_MS;
    const mismatch = c.paddock !== null && c.paddock.diet !== c.species.diet;
    return atRisk || mismatch;
  }).length;
}
