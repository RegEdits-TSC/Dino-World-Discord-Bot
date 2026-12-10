import { eq } from 'drizzle-orm';
import type { Ctx } from '../../core/context.js';
import { schema } from '../../core/db/index.js';
import { track } from '../../core/stats.js';
import type { Rarity } from '../../data/types.js';

export interface EggConfirmation { messageId: string; price: number }
export class EggReceiptError extends Error {}

interface EggOrder {
  rarity: Rarity;
  speciesId: string | null;
  debit: { cash: number } | { shards: number };
  reason: string;
}

// A Discord reply has one stable message ID across clicks and restarts. Each new
// confirmation gets its own message, even when two cards quote identical terms.
export function purchaseEgg(ctx: Ctx, userId: string, confirmation: EggConfirmation | undefined,
  getOrder: (now: number) => EggOrder) {
  return ctx.db.transaction(tx => {
    if (confirmation) {
      if (!confirmation.messageId) throw new EggReceiptError('Open a fresh purchase confirmation.');
      const receipt = tx.select().from(schema.txLog)
        .where(eq(schema.txLog.purchaseMessageId, confirmation.messageId)).get();
      if (receipt) {
        if (receipt.userId !== userId) throw new EggReceiptError('That is not your purchase.');
        throw new EggReceiptError(`This confirmation was already used for egg #${receipt.purchasedEggId}. No additional charge.`);
      }
    }
    const now = ctx.now();
    const order = getOrder(now);
    const chargeId = ctx.economy.apply(userId, order.debit, order.reason, now);
    const egg = tx.insert(schema.eggs).values({
      userId, rarity: order.rarity, speciesId: order.speciesId, source: 'shop', obtainedAt: now,
    }).returning().get();
    if (confirmation) {
      tx.update(schema.txLog).set({ purchaseMessageId: confirmation.messageId, purchasedEggId: egg.id })
        .where(eq(schema.txLog.id, chargeId)).run();
    }
    track(ctx, userId, 'shop_purchases', 1);
    return egg;
  }, { behavior: 'immediate' });
}
