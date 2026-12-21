import { finishDigClockChange } from './claim-clock.js';
import { InsufficientFundsError } from '../../core/economy.js';
import { newerQuestDay } from '../../core/stats.js';
import { createHash } from 'node:crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { schema } from '../../core/db/index.js';
import type { Ctx } from '../../core/context.js';
import type { Rarity } from '../../data/types.js';
import { EXPEDITION_SITES, type SiteDef } from '../../data/sites.js';
import { siteUnlocked } from '../park/rating.js';
import { rollRarityFromOdds, rollIntInclusive } from '../../core/rolls.js';
import { foodsForDiet, type FoodId } from '../../data/foods.js';
import { trackSeasonAction } from '../daily/season.js';
import { RARITY_LADDER } from '../../data/breeding.js';
import { parkControlKey } from '../park/control-key.js';
import type { ExpeditionRewardTerms } from '../../core/db/schema.js';
import { eventMods } from '../../core/world.js';

export class ExpeditionError extends Error {}
export class ExpeditionQuoteRequired extends ExpeditionError {
  constructor(readonly at: number, readonly fee: number, readonly duration: number, readonly rewards: ExpeditionRewardTerms) {
    super('Choose the current expedition terms before departure.');
  }
}
export type Expedition = typeof schema.expeditions.$inferSelect;
// The same one-line `$inferSelect` alias several other services declare for themselves.
// Enumerate them with `grep -rn "type Egg = typeof schema.eggs" src/`. Declared locally
// rather than imported from ../hatchery/service.js so this service keeps no import edge
// into another gameplay module for a type it can spell in one line.
export type Egg = typeof schema.eggs.$inferSelect;
export interface Loot { eggRarity: Rarity; cash: number; food: { foodId: FoodId; qty: number } }

export function listSites(hw: number): SiteDef[] {
  return Object.values(EXPEDITION_SITES).filter((s) => siteUnlocked(s.unlockRating, hw));
}

/**
 * Expedition fee after the day's world event, floored at 1 cash so a steep
 * discount can never make an expedition free — same round-with-floor shape as
 * feedCostFor (src/modules/care/service.ts:28-32). Round, not ceil: ceil is
 * float-unsafe (200 * 1.1 === 220.00000000000003, so Math.ceil would silently
 * overcharge by a whole cash unit) and was, before this fix, the only Math.ceil
 * ever applied to a money value in the repo. Exported (not inlined) so both
 * call sites — the real charge in startExpedition and the autocomplete quote
 * in index.ts — share one definition and a fractional multiplier can be unit
 * tested directly, since no shipped world event produces a fractional
 * expeditionFee today (WORLD_EVENTS only ever sets it to 1 or 2).
 */
export function expeditionFeeFor(cost: number, feeMult: number): number {
  return Math.max(1, Math.round(cost * feeMult));
}

/**
 * Expedition bonus-cash payout after the day's world event. Plain Math.round —
 * no floor, unlike the fee: every site's bonusCash range has a strictly
 * positive minimum, so a payout can only round to 0 if fed a 0 raw roll, which
 * never happens. Exported for the same reason as expeditionFeeFor: no shipped
 * event's expeditionCash (only fossil_rush, at a flat 1.5) can, over an
 * integer roll, land on any fraction other than .0 or .5 — round and ceil
 * always agree at exactly .5, so the real pipeline alone can prove "not floor"
 * but never "not ceil". A synthetic multiplier closes that gap honestly.
 */
export function expeditionCashFor(raw: number, cashMult: number): number {
  return Math.round(raw * cashMult);
}

/**
 * Move every entry `step` places along the rarity ladder, clamping at both ends
 * and merging entries that collide. Total weight is preserved, so this changes
 * the SHAPE of the distribution without changing how many rng draws follow —
 * claimExpedition's draw ORDER is load-bearing for seeded fixtures.
 */
export function shiftOdds(
  odds: Array<{ rarity: Rarity; weight: number }>,
  step: -1 | 0 | 1,
): Array<{ rarity: Rarity; weight: number }> {
  if (step === 0) return odds;
  const merged = new Map<Rarity, number>();
  for (const o of odds) {
    const idx = RARITY_LADDER.indexOf(o.rarity);
    const moved = RARITY_LADDER[Math.min(RARITY_LADDER.length - 1, Math.max(0, idx + step))];
    merged.set(moved, (merged.get(moved) ?? 0) + o.weight);
  }
  return RARITY_LADDER
    .filter((r) => merged.has(r))
    .map((r) => ({ rarity: r, weight: merged.get(r)! }));
}
export function activeExpedition(ctx: Ctx, userId: string, expeditionId?: number): Expedition | undefined {
  return ctx.db.select().from(schema.expeditions)
    .where(and(eq(schema.expeditions.userId, userId), isNull(schema.expeditions.claimedAt),
      expeditionId === undefined ? undefined : eq(schema.expeditions.id, expeditionId)))
    .orderBy(schema.expeditions.returnsAt, schema.expeditions.id).get();
}
export function rewardQuote(terms: ExpeditionRewardTerms): string {
  return `${terms.expeditionCash},${terms.expeditionOddsShift}`;
}

// A new departure retires all older offers. Claimed expedition rows survive
// until reset or deletion, both of which also change the park key.
export function repeatDigKey(ctx: Ctx, userId: string): string | undefined {
  const park = parkControlKey(ctx, userId);
  if (!park) return;
  const last = ctx.db.$client.prepare('SELECT MAX(id) FROM expeditions WHERE user_id = ?').pluck().get(userId);
  return createHash('sha256').update(JSON.stringify([park, last])).digest('base64url').slice(0, 22);
}

export interface ExpeditionQuote {
  repeatKey?: string;
  fee: number;
  rewards: string;
  duration?: number;
  firstParkKey?: string;
}

// The preview and the debit use the same eligibility and event checks.
export function departureTerms(ctx: Ctx, userId: string, siteId: string, selection?: ExpeditionQuote | 'typed-site', opening = false) {
  const site = EXPEDITION_SITES[siteId];
  if (!Object.hasOwn(EXPEDITION_SITES, siteId)) throw new ExpeditionError('Unknown site.');
  const quote = selection === 'typed-site' ? undefined : selection;
  if (activeExpedition(ctx, userId)) throw new ExpeditionError('You already have an expedition out — claim it first.');
  if (quote?.firstParkKey !== undefined && parkControlKey(ctx, userId) !== quote.firstParkKey) {
    throw new ExpeditionError('Your park changed. Open a new expedition preview.');
  }
  if (quote?.repeatKey !== undefined && repeatDigKey(ctx, userId) !== quote.repeatKey) {
    throw new ExpeditionError('This dig preview expired. Open a new preview or use `/expedition status`.');
  }
  const owner = ctx.db.select({ cash: schema.users.cash, rating: schema.users.ratingHighWater })
    .from(schema.users).where(eq(schema.users.discordId, userId)).get();
  if (!owner && !opening) throw new ExpeditionError('Open your park before starting a dig.');
  if (!siteUnlocked(site.unlockRating, owner?.rating ?? 0)) throw new ExpeditionError('That site is not unlocked yet.');
  const now = ctx.now();
  const savedDay = newerQuestDay(ctx, userId, now);
  if (savedDay) throw new ExpeditionError(`Your park has activity saved for ${savedDay} UTC. Wait until then to send a crew. No charge.`);
  // Duration and fee are captured HERE, at start — not re-derived at claim.
  // returnsAt is written to the row and drives the scheduler timer; an event
  // ending (or starting) mid-flight must never retroactively move it.
  const mods = eventMods(now);
  const returnsAt = now + Math.round(site.durationMs * mods.expeditionMs);
  const fee = expeditionFeeFor(site.cost, mods.expeditionFee);
  if (quote && fee !== quote.fee) {
    throw new ExpeditionError(`${site.name} costs ${fee.toLocaleString('en-US')} cash now, not ${quote.fee.toLocaleString('en-US')} — reopen the expedition preview for the current price.`);
  }
  const rewardTerms = { expeditionCash: mods.expeditionCash, expeditionOddsShift: mods.expeditionOddsShift };
  if (selection === 'typed-site' && (fee !== site.cost || returnsAt - now !== site.durationMs
    || rewardTerms.expeditionCash !== 1 || rewardTerms.expeditionOddsShift !== 0)) {
    throw new ExpeditionQuoteRequired(now, fee, returnsAt - now, rewardTerms);
  }
  if (quote && quote.rewards !== rewardQuote(rewardTerms)) {
    throw new ExpeditionError('The cash bonus or egg odds changed. Reopen the expedition preview before sending your crew.');
  }
  if (quote?.duration !== undefined && returnsAt - now !== quote.duration) throw new ExpeditionError('The trip time changed. Reopen the expedition preview.');
  if (quote?.firstParkKey !== undefined) {
    const previous = ctx.db.select({ id: schema.expeditions.id }).from(schema.expeditions)
      .where(eq(schema.expeditions.userId, userId)).limit(1).get();
    if (previous) throw new ExpeditionError('Your first dig already started. Use `/expedition status` or open a new dig.');
  }
  return { now, returnsAt, fee, rewardTerms, cash: owner?.cash };
}

export function startExpedition(ctx: Ctx, userId: string, siteId: string, guildId: string | null, selection?: ExpeditionQuote | 'typed-site',
  prepareAction?: (at?: number) => Ctx, orderKey?: string): Expedition {
  return ctx.db.transaction(() => {
    const { now, returnsAt, fee, rewardTerms, cash } = departureTerms(ctx, userId, siteId, selection);
    if (cash === undefined) throw new ExpeditionError('Open your park before starting a dig.');
    if (cash < fee) throw new InsufficientFundsError('cash', fee, cash);
    const progress = prepareAction?.(now);
    progress?.preparePlayerProgress?.({ ...progress, now: () => now }, userId);
    const receipt = ctx.economy.apply(userId, { cash: -fee }, `expedition:${siteId}`, now);
    if (orderKey) {
      const saved = ctx.db.update(schema.txLog).set({ purchaseMessageId: orderKey }).where(eq(schema.txLog.id, receipt)).run();
      if (saved.changes !== 1) throw new Error('Missing expedition order receipt');
    }
    const exp = ctx.db.insert(schema.expeditions).values({
      userId, siteId, departedAt: now, returnsAt, rewardTerms, loot: null, claimedAt: null,
    }).returning().get();
    ctx.scheduler.enqueue({ kind: 'expedition_return', userId, refId: exp.id, originGuildId: guildId, firesAt: returnsAt });
    return exp;
  }, { behavior: 'immediate' });
}
// A slash claim has no expedition ID. Retire its Discord issue time even on
// an ordinary refusal, so a redelivery cannot select a later ready trip.
// Tied and older commands can be reopened. Existing ID-bound buttons remain usable.
export function claimFromCommand(ctx: Ctx, userId: string, issued: number, prepareAction?: (at?: number) => Ctx) {
  const result = ctx.db.transaction(() => {
    const u = schema.users;
    const owner = ctx.db.select({ created: u.createdAt, retired: u.eggRetiredThrough, last: u.digClaimThrough,
      pending: u.digClaimPending }).from(u).where(eq(u.discordId, userId)).get();
    if (!owner) {
      // A refused request must not select a future park if the clock moves
      // backward before opening. Keep only the shared anonymous issue time.
      if (Number.isSafeInteger(issued) && issued > 0) {
        const clock = schema.foodOrderClock;
        ctx.db.update(clock).set({ latestEggAt: issued })
          .where(and(eq(clock.id, 1), sql`coalesce(${clock.latestEggAt}, 0) < ${issued}`)).run();
      }
      return new ExpeditionError('You have no expedition to claim. Start one with /expedition start.');
    }
    if (!Number.isSafeInteger(issued) || issued <= Math.max(owner.created, owner.retired ?? 0, owner.last ?? 0)) {
      return new ExpeditionError('That claim is out of date. Check /expedition status and reopen /expedition claim for a ready trip.');
    }
    const now = ctx.now();
    ctx.db.update(u).set({ digClaimThrough: owner.pending ? Math.max(issued, now) : issued, digClaimPending: false })
      .where(eq(u.discordId, userId)).run();
    if (owner.pending) return new ExpeditionError('The park clock changed or another crew was collected. Reopen /expedition claim to collect a ready trip.');
    const trip = activeExpedition(ctx, userId);
    if (!trip) return new ExpeditionError('You have no expedition to claim.');
    if (trip.returnsAt > now) return new ExpeditionError('Your expedition has not returned yet.');
    if (trip.returnsAt > issued) return new ExpeditionError('That command was sent before the crew returned. Reopen /expedition claim.');
    return claimExpedition({ ...ctx, now: () => now }, userId, trip.id, prepareAction);
  }, { behavior: 'immediate' });
  if (result instanceof ExpeditionError) throw result;
  finishDigClockChange(ctx, userId);
  return result;
}

export function claimExpedition(ctx: Ctx, userId: string, expectedExpeditionId?: number,
  prepareAction?: (at?: number) => Ctx): { loot: Loot; site: SiteDef; egg: Egg; rewardTerms: ExpeditionRewardTerms; legacy: boolean } {
  const result = ctx.db.transaction(() => {
    const exp = activeExpedition(ctx, userId, expectedExpeditionId);
    if (!exp && expectedExpeditionId !== undefined) {
      throw new ExpeditionError('This card is out of date. Use `/expedition status` to check your current dig.');
    }
    if (!exp) throw new ExpeditionError('You have no expedition to claim.');
    const now = ctx.now();
    if (exp.returnsAt > now) throw new ExpeditionError('Your expedition has not returned yet.');
    // A stale button must neither refresh the player's board nor touch a replacement park.
    const progress = prepareAction?.(now) ?? ctx;
    const site = EXPEDITION_SITES[exp.siteId];
    // In-flight trips from before migration 0038 retain their advertised claim-day terms.
    const mods = exp.rewardTerms ?? eventMods(now);
    // shiftOdds is a pure array transform consuming zero rng: the draw order
    // below (eggRarity -> lootDiet -> bonusCash -> bonusFood) stays fixed, so
    // seeded fixtures in tests/expeditions.test.ts are unaffected on a calm day.
    const eggRarity = rollRarityFromOdds(shiftOdds(site.eggOdds, mods.expeditionOddsShift), ctx.rng);
    const lootDiet = ctx.rng() < 0.5 ? 'herbivore' : 'carnivore';
    const loot: Loot = {
      eggRarity,
      cash: expeditionCashFor(rollIntInclusive(site.bonusCash[0], site.bonusCash[1], ctx.rng), mods.expeditionCash),
      food: { foodId: foodsForDiet(lootDiet)[0].id, qty: rollIntInclusive(site.bonusFood[0], site.bonusFood[1], ctx.rng) },
    };
    ctx.economy.apply(userId, { cash: loot.cash, foods: { [loot.food.foodId]: loot.food.qty } }, `expedition-loot:${exp.siteId}`, now);
    // .returning().get(), not .run(): the claim reply mints an Incubate button that carries
    // this egg's id, and "re-read the newest egg" would pick the wrong row for a player who
    // already owned eggs.
    const egg = ctx.db.insert(schema.eggs).values({
      userId, rarity: eggRarity, speciesId: null, source: 'expedition', obtainedAt: now,
    }).returning().get();
    ctx.db.update(schema.expeditions).set({ claimedAt: now, loot })
      .where(eq(schema.expeditions.id, exp.id)).run();
    // A button can change which trip a pending slash request would select
    // in a legacy park with multiple ready crews. Retire requests through
    // the collection instant on both routes, within the payout transaction.
    const u = schema.users;
    const remaining = activeExpedition(ctx, userId);
    ctx.db.update(u).set({ digClaimThrough: sql`max(coalesce(${u.digClaimThrough}, 0), ${now})`,
      ...(remaining ? { digClaimPending: true } : {}) })
      .where(eq(u.discordId, userId)).run();
    trackSeasonAction({ ...progress, now: () => now }, userId, 'expeditions_claimed', 1, 'explore');
    return { loot, site, egg, rewardTerms: mods, legacy: exp.rewardTerms === null };
  }, { behavior: 'immediate' });
  finishDigClockChange(ctx, userId);
  return result;
}
