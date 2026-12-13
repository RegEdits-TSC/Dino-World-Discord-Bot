import { and, eq, gt } from 'drizzle-orm';
import { dayKeyUTC } from '../../core/clock.js';
import type { Ctx } from '../../core/context.js';
import { schema } from '../../core/db/index.js';
import { parkControlKey } from '../park/control-key.js';
import { recordDailyAction } from '../daily/action-credit.js';
import type { Rarity } from '../../data/types.js';

export interface EggConfirmation { messageId: string; price: number; park: string }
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
  chargeForOrder: (now: number) => EggOrder, prepareAction?: (at?: number) => Ctx) {
  return ctx.db.transaction(tx => {
    if (confirmation) {
      // Check before receipt lookup as well as charging. A reset can keep the old ledger.
      if (confirmation.park && confirmation.park !== parkControlKey(ctx, userId)) {
        throw new EggReceiptError('That quote belongs to an earlier park. Open `/shop egg` or `/mythic` for a fresh quote.');
      }
      if (!confirmation.messageId) throw new EggReceiptError('Open a fresh purchase confirmation.');
      const receipt = tx.select().from(schema.txLog)
        .where(eq(schema.txLog.purchaseMessageId, confirmation.messageId)).get();
      if (receipt) {
        if (receipt.userId !== userId) throw new EggReceiptError('That is not your purchase.');
        if (receipt.purchasedEggId === null) throw new EggReceiptError('This purchase has already been recorded.');
        throw new UsedEggConfirmation(receipt.purchasedEggId);
      }
      // Legacy shop cards may recover their own paid receipt, never place an order.
      if (!confirmation.park) throw new EggReceiptError('This older quote has expired. Open /shop egg for a fresh quote.');
    }
    const now = ctx.now();
    // On a worker whose clock moved backwards, a newer board cannot be
    // replaced. Do not debit a confirmation whose progress would be backdated.
    if (confirmation && ctx.config.modules.daily && tx.select({ id: schema.dailyQuests.id })
      .from(schema.dailyQuests).where(and(eq(schema.dailyQuests.userId, userId),
        gt(schema.dailyQuests.dayKey, dayKeyUTC(now)))).get()) {
      throw new EggReceiptError('The game clock is behind your quest board. No charge. Try again later.');
    }
    const order = chargeForOrder(now);
    // No hooks on refusals or replays. Establish the board after payment but
    // before adding the egg or awarding credit, using the debit's UTC day.
    const progress = prepareAction?.(now) ?? ctx;
    if (prepareAction) progress.preparePlayerProgress?.({ ...progress, now: () => now }, userId);
    const egg = tx.insert(schema.eggs).values({
      userId, rarity: order.rarity, speciesId: order.speciesId, source: 'shop', obtainedAt: now,
    }).returning().get();
    if (confirmation) {
      tx.update(schema.txLog).set({ purchaseMessageId: confirmation.messageId, purchasedEggId: egg.id })
        .where(eq(schema.txLog.id, order.chargeId)).run();
    }
    recordDailyAction(progress, userId, 'shop_purchases', now);
    return egg;
  }, { behavior: 'immediate' });
}
