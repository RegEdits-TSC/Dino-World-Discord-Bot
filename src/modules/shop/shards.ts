import { createHash } from 'node:crypto';
import { parkControlKey } from '../park/control-key.js';
import { individualName } from '../../core/text.js';
import { withIncomeChange } from '../park/income.js';
import { and, eq } from 'drizzle-orm';
import { schema } from '../../core/db/index.js';
import type { Ctx } from '../../core/context.js';
import type { Rarity } from '../../data/types.js';
import { RARITY } from '../../data/rarity.js';
import { getSpecies, speciesByRarity } from '../../data/species/index.js';
import { rollSellShards } from '../../core/rolls.js';
import { saleBlockReason } from './sale-eligibility.js';
import { locksFor } from '../../core/locks.js';
import { mythicUnlocked, recomputeRating } from '../park/rating.js';
import { SHARD_DAILY_CAP, SHARD_WINDOW_MS, MYTHIC_SHARD_COST, SELL_CASH } from '../../data/sell.js';
import { purchaseEgg, type EggConfirmation } from './purchase.js';
import { trackSeasonAction } from '../daily/season.js';
import { eventMods } from '../../core/world.js';
export { SHARD_DAILY_CAP } from '../../data/sell.js';

export class ShardError extends Error {}
type Egg = typeof schema.eggs.$inferSelect;
type Species = ReturnType<typeof getSpecies>;

/**
 * Round-only (no floor) — a payout, not a charge, same shape as
 * expeditionCashFor (src/modules/expeditions/service.ts:50-52). SELL_CASH's
 * minimum is common at 50, and the only shipped event touching sellCash
 * (market_panic) sets it to a flat 0.8 — 50 * 0.8 = 40, nowhere near 0, so a
 * floor has nothing to guard against today. Exported as its own (base, mult)
 * pure function, same reasoning as service.ts's roundCharge: no shipped
 * event's sellCash lands on a fractional SELL_CASH product either, so a
 * fractional multiplier has to be unit tested directly against this.
 */
export function roundPayout(base: number, mult: number): number {
  return Math.round(base * mult);
}

// Sell payout after the day's world event. Exported so sellDino's charge,
// previewSell's quote, and the /sell autocomplete label all read one number.
export function sellCashAt(rarity: Rarity, now: number): number {
  return roundPayout(SELL_CASH[rarity], eventMods(now).sellCash);
}

type SaleQuote = { identity: string; cashValue: number; minShards: number; maxShards: number };

export class SaleQuoteChanged extends ShardError {
  constructor(readonly quote: SaleQuote & { capReached: boolean; name: string }) {
    super('Sale terms changed. Review the dinosaur and payout before confirming.');
  }
}

function saleState(ctx: Ctx, userId: string, dinoId: number, now: number) {
  const dino = ctx.db.select().from(schema.dinos)
    .where(and(eq(schema.dinos.id, dinoId), eq(schema.dinos.userId, userId))).get();
  if (!dino) throw new ShardError('You do not own that dino.');
  const species = getSpecies(dino.speciesId);
  const user = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, userId)).get()!;
  const reset = now - user.shardsWindowStart >= SHARD_WINDOW_MS;
  const windowStart = reset ? now : user.shardsWindowStart;
  const earned = reset ? 0 : user.shardsWindowEarned;
  const remaining = Math.max(0, SHARD_DAILY_CAP - earned);
  const [lo, hi] = RARITY[species.rarity].sellShards;
  const quote = {
    identity: createHash('sha256').update(JSON.stringify([
      userId, parkControlKey(ctx, userId), dinoId, dino.speciesId, dino.nickname, species.name,
    ])).digest('base64url').slice(0, 22),
    name: individualName(dino.nickname, species.name),
    minShards: dino.viaTrade ? 0 : Math.min(lo, remaining),
    maxShards: dino.viaTrade ? 0 : Math.min(hi, remaining),
    cashValue: sellCashAt(species.rarity, now),
    capReached: remaining === 0,
  };
  return { species, viaTrade: dino.viaTrade, quote, remaining, windowStart, earned };
}

export function previewSell(ctx: Ctx, userId: string, dinoId: number) {
  const { species, quote } = saleState(ctx, userId, dinoId, ctx.now());
  return { ...quote, sellable: !saleBlockReason(species.rarity, locksFor(ctx, userId).dinos.has(dinoId)) };
}

export function sellDino(ctx: Ctx, userId: string, dinoId: number, expected?: SaleQuote) {
  return withIncomeChange(ctx, [userId], now => {
    const { species, viaTrade, quote, remaining, windowStart, earned } = saleState(ctx, userId, dinoId, now);
    const blocked = saleBlockReason(species.rarity, species.rarity !== 'mythic' && locksFor(ctx, userId).dinos.has(dinoId));
    if (blocked) throw new ShardError(blocked);
    if (expected && (expected.identity !== quote.identity || expected.cashValue !== quote.cashValue
        || expected.minShards !== quote.minShards || expected.maxShards !== quote.maxShards)) {
      throw new SaleQuoteChanged(quote);
    }
    const rolled = viaTrade ? 0 : rollSellShards(species.rarity, ctx.rng);
    const shards = Math.min(rolled, remaining);
    const cash = quote.cashValue;
    trackSeasonAction({ ...ctx, now: () => now }, userId, 'dinos_sold', 1);
    ctx.economy.apply(userId, { cash, shards }, `sell:${species.id}`, now);
    ctx.db.update(schema.users)
      .set({ shardsWindowStart: windowStart, shardsWindowEarned: earned + shards })
      .where(eq(schema.users.discordId, userId)).run();
    ctx.db.delete(schema.dinos).where(eq(schema.dinos.id, dinoId)).run();
    recomputeRating(ctx, userId);
    return { cash, shards, capped: shards < rolled };
  });
}

export function buyMythicEgg(ctx: Ctx, userId: string, speciesId: string,
  confirmation?: EggConfirmation, prepareAction?: (at?: number) => Ctx): Egg {
  return purchaseEgg(ctx, userId, confirmation, now => {
    const user = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, userId)).get()!;
    if (!mythicUnlocked(user.ratingHighWater)) throw new ShardError('Reach 8★ park rating to unlock Mythic purchases.');
    const species = getSpecies(speciesId);
    if (species.rarity !== 'mythic') throw new ShardError('That is not a Mythic species.');
    if (confirmation && confirmation.price !== MYTHIC_SHARD_COST) throw new ShardError('The price changed. Open /mythic for the current price.');
    const chargeId = ctx.economy.apply(userId, { shards: -MYTHIC_SHARD_COST }, `mythic:${speciesId}`, now);
    // Prepare the board before inserting the egg or recording progress, only after payment succeeds.
    const progress = prepareAction?.(now);
    // Retry the same baseline if the best-effort pre-dispatch hook could not establish it.
    progress?.preparePlayerProgress?.({ ...progress, now: () => now }, userId);
    return { rarity: 'mythic', speciesId, chargeId };
  });
}

export function mythicSpeciesChoices(): Species[] { return speciesByRarity('mythic'); }
