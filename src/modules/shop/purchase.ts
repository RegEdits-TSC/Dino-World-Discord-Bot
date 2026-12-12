import { eq } from 'drizzle-orm';
import type { Ctx } from '../../core/context.js';
import { schema } from '../../core/db/index.js';
import { recordDailyAction } from '../daily/action-credit.js';
import type { Rarity } from '../../data/types.js';

export interface EggConfirmation { messageId: string; price: number }
export class EggReceiptError extends Error {}
export class UsedEggConfirmation extends EggReceiptError {
  constructor(readonly eggId: number) {
    super(`This confirmation was already used for egg #${eggId}. No additional charge.`);
  }
}

interface EggOrder {
  rarity: Rarity;
  speciesId: string | null;
  chargeId: number;
}

// A Discord reply has one stable message ID across clicks and restarts. Each new
// confirmation gets its own message, even when two cards quote identical terms.
export function purchaseEgg(ctx: Ctx, userId: string, confirmation: EggConfirmation | undefined,
  chargeForOrder: (now: number) => EggOrder) {
  return ctx.db.transaction(tx => {
    if (confirmation) {
      if (!confirmation.messageId) throw new EggReceiptError('Open a fresh purchase confirmation.');
      const receipt = tx.select().from(schema.txLog)
        .where(eq(schema.txLog.purchaseMessageId, confirmation.messageId)).get();
      if (receipt) {
        if (receipt.userId !== userId) throw new EggReceiptError('That is not your purchase.');
        if (receipt.purchasedEggId === null) throw new EggReceiptError('This purchase has already been recorded.');
        throw new UsedEggConfirmation(receipt.purchasedEggId);
      }
    }
    const now = ctx.now();
    const order = chargeForOrder(now);
    const egg = tx.insert(schema.eggs).values({
      userId, rarity: order.rarity, speciesId: order.speciesId, source: 'shop', obtainedAt: now,
    }).returning().get();
    if (confirmation) {
      tx.update(schema.txLog).set({ purchaseMessageId: confirmation.messageId, purchasedEggId: egg.id })
        .where(eq(schema.txLog.id, order.chargeId)).run();
    }
    recordDailyAction(ctx, userId, 'shop_purchases', now);
    return egg;
  }, { behavior: 'immediate' });
}
