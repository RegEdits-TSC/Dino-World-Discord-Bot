import { createHash } from 'node:crypto';
import { and, eq, gt } from 'drizzle-orm';
import { dayKeyUTC } from '../../core/clock.js';
import type { Ctx } from '../../core/context.js';
import { schema } from '../../core/db/index.js';
import { SPLICE_SHARD_COST } from '../../data/breeding.js';
import { parkControlKey } from '../park/control-key.js';
import { BreedError, spliceDino } from './service.js';

type Subject = Pick<typeof schema.dinos.$inferSelect, 'userId' | 'speciesId' | 'id' | 'traits'>;
const expired = 'This splice preview is out of date. Open /splice again.';

// Bind the displayed terms to this park. The router verifies that the component
// belongs to the message. The message ID identifies the order across clicks.
export function spliceQuote(ctx: Ctx, d: Subject, slot: number): string {
  const park = parkControlKey(ctx, d.userId);
  if (!park) throw new BreedError(expired);
  return createHash('sha256').update(JSON.stringify([
    park, d.userId, d.id, d.speciesId, d.traits, slot, SPLICE_SHARD_COST,
  ])).digest('base64url').slice(0, 22);
}

interface Result {
  slot: number;
  quote: string;
  speciesId: string;
  before: string[];
  after: string[];
}

export function confirmSplice(ctx: Ctx, userId: string, order: {
  messageId: string; dinoId: number; slot: number; quote: string;
}, prepareAction?: (at?: number) => Ctx) {
  const { messageId, dinoId, slot, quote } = order;
  if (!messageId || !quote || !Number.isSafeInteger(dinoId) || dinoId <= 0 || (slot !== 0 && slot !== 1)) {
    throw new BreedError(expired);
  }
  const log = schema.txLog;
  const key = `splice:${messageId}`;
  return ctx.db.transaction(tx => {
    // Check before any daily preparation, income settlement, RNG or live
    // animal lookup. The original owner may have sold the animal since.
    const paid = tx.select().from(log).where(eq(log.purchaseMessageId, key)).get();
    if (paid) {
      if (paid.userId !== userId || paid.reason !== `splice:${dinoId}` || !paid.spliceResult) {
        throw new BreedError(expired);
      }
      const result: Result = JSON.parse(paid.spliceResult);
      if (result.quote !== quote || result.slot !== slot) throw new BreedError(expired);
      return { ...result, replay: true };
    }

    const d = tx.select().from(schema.dinos)
      .where(and(eq(schema.dinos.userId, userId), eq(schema.dinos.id, dinoId))).get();
    if (!d) throw new BreedError('You do not own that dino.');
    if (quote !== spliceQuote(ctx, d, slot)) throw new BreedError(expired);
    const now = ctx.now();
    const quests = schema.dailyQuests;
    if (ctx.config.modules.daily && tx.select({ id: quests.id }).from(quests)
      .where(and(eq(quests.userId, userId), gt(quests.dayKey, dayKeyUTC(now)))).get()) {
      throw new BreedError('The clock is behind your quest board. No charge. Try again later.');
    }
    const { before, after, chargeId } = spliceDino({ ...ctx, now: () => now }, userId, dinoId, slot, prepareAction);
    const result: Result = { slot, quote, speciesId: d.speciesId, before, after };
    const saved = tx.update(log).set({ purchaseMessageId: key, spliceResult: JSON.stringify(result) })
      .where(and(eq(log.id, chargeId), eq(log.userId, userId))).run();
    if (saved.changes !== 1) throw new Error('Could not record splice result');
    return { ...result, replay: false };
  }, { behavior: 'immediate' });
}
