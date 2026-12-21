import { and, eq, gt } from 'drizzle-orm';
import { newerQuestDay } from '../../core/stats.js';
import type { Ctx } from '../../core/context.js';
import { schema } from '../../core/db/index.js';
import { parkControlKey, RESET_MARKER_REASON } from '../park/control-key.js';
import { recordDailyAction } from '../daily/action-credit.js';
import type { Rarity } from '../../data/types.js';

export interface EggConfirmation { messageId: string; price: number; park: string }
export class EggReceiptError extends Error {}
export class UsedEggConfirmation extends EggReceiptError {
  constructor(readonly eggId: number) {
    super(`This confirmation was already used for egg #${eggId}. No additional charge.`);
  }
}

export function checkEggOrderDate(ctx: Ctx, userId: string, now: number): void {
  if (newerQuestDay(ctx, userId, now)) {
    throw new EggReceiptError('The park clock is behind your saved activity. No charge. Try again when the clock catches up.');
  }
}

export function checkEggReceipt(ctx: Ctx, userId: string, key: string, bound = false) {
  const receipt = ctx.db.select().from(schema.txLog)
    .where(eq(schema.txLog.purchaseMessageId, key)).get();
  if (receipt) {
    if (receipt.userId !== userId) throw new EggReceiptError('That is not your purchase.');
    // Both direct commands and older Shop cards lack a park key. The ledger survives a reset, so
    // use its ordering even when payment and reset share a timestamp.
    const log = schema.txLog;
    if (!bound && (!parkControlKey(ctx, userId) || ctx.db.select({ id: log.id }).from(log).where(and(
      eq(log.userId, userId), eq(log.reason, RESET_MARKER_REASON), gt(log.id, receipt.id),
    )).get())) throw new EggReceiptError('That quote belongs to an earlier park. Open /shop egg for a fresh quote.');
    if (receipt.purchasedEggId === null) throw new EggReceiptError('This purchase has already been recorded.');
    throw new UsedEggConfirmation(receipt.purchasedEggId);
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
      checkEggReceipt(ctx, userId, confirmation.messageId, !!confirmation.park);
      // Legacy shop cards may recover their own paid receipt, never place an order.
      if (!confirmation.park) throw new EggReceiptError('This older quote has expired. Open /shop egg for a fresh quote.');
    }
    const now = ctx.now();
    // Paid receipts remain readable. Every new debit waits for the saved UTC
    // date, including one-step orders and Hub visits while Daily is paused.
    checkEggOrderDate(ctx, userId, now);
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
