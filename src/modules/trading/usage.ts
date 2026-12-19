import { and, count, eq, gt, sum } from 'drizzle-orm';
import type { Ctx } from '../../core/context.js';
import { schema } from '../../core/db/index.js';
import { TRADE_EXPIRY_MS } from '../../data/trade.js';

// Use inside the caller's transaction. Resolved trades still consume a slot.
// A partner reset or deletion can move that usage to an anonymous counter.
export function outgoingOffersUsed(ctx: Ctx, userId: string, now = ctx.now()): number {
  const since = now - TRADE_EXPIRY_MS;
  const { trades, personalOfferUsage } = schema;
  const recent = ctx.db.select({ n: count() }).from(trades)
    .where(and(eq(trades.fromUser, userId), gt(trades.createdAt, since))).get()!;
  const former = ctx.db.select({ n: sum(personalOfferUsage.quantity) }).from(personalOfferUsage)
    .where(and(eq(personalOfferUsage.userId, userId), gt(personalOfferUsage.offeredAt, since))).get();
  return recent.n + Number(former?.n ?? 0);
}
