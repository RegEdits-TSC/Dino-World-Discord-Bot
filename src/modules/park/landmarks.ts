import { InsufficientFundsError } from '../../core/economy.js';
import { parkControlKey } from './control-key.js';
import { eq } from 'drizzle-orm';
import { schema } from '../../core/db/index.js';
import type { Ctx } from '../../core/context.js';
import { LANDMARKS, landmarkFor, MAX_LANDMARK_TIER, type LandmarkDef } from '../../data/landmarks.js';

export class LandmarkMaxedError extends Error {
  // The top rung's name is read off LANDMARKS rather than retyped: nothing else pinned
  // the literal to the table, so renaming the last rung or appending a seventh would
  // have left this message naming a landmark that is no longer the top of the ladder.
  constructor() {
    super(`Your park already has the ${LANDMARKS[MAX_LANDMARK_TIER - 1].name} — there is nothing further to build.`);
  }
}

export function landmarkTierOf(ctx: Ctx, userId: string): number {
  return ctx.db.select().from(schema.users).where(eq(schema.users.discordId, userId)).get()?.landmarkTier ?? 0;
}

/** The only rung a player may buy: the one after their current tier. */
export function nextLandmark(ctx: Ctx, userId: string): LandmarkDef | null {
  return landmarkFor(landmarkTierOf(ctx, userId) + 1);
}

export class LandmarkQuoteError extends Error {
  constructor() { super('That landmark offer changed. Reopen `/park landmark` for the current price.'); }
}

type LandmarkQuote = { tier: number; price: number; parkKey: string };

/** Only the next tier is for sale. Validate the displayed terms under the same lock as the debit. */
export function buyLandmark(ctx: Ctx, userId: string, quote: LandmarkQuote, prepareAction?: (at: number) => Ctx): LandmarkDef {
  return ctx.db.transaction(() => {
    const user = ctx.db.select({ tier: schema.users.landmarkTier, cash: schema.users.cash })
      .from(schema.users).where(eq(schema.users.discordId, userId)).get();
    if (!user) throw new LandmarkQuoteError();
    const tier = user.tier + 1;
    const def = landmarkFor(tier);
    if (!def) throw new LandmarkMaxedError();
    if (quote.tier !== tier || quote.price !== def.cost || parkControlKey(ctx, userId) !== quote.parkKey) {
      throw new LandmarkQuoteError();
    }
    if (user.cash < def.cost) throw new InsufficientFundsError('cash', def.cost, user.cash);
    const now = ctx.now();
    prepareAction?.(now);
    ctx.economy.apply(userId, { cash: -def.cost }, `landmark:${tier}`, now);
    ctx.db.update(schema.users).set({ landmarkTier: tier })
      .where(eq(schema.users.discordId, userId)).run();
    return def;
  }, { behavior: 'immediate' });
}
