import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { Ctx } from '../../core/context.js';
import { schema } from '../../core/db/index.js';
import { InsufficientFundsError } from '../../core/economy.js';
import { parkRequestState } from '../park/control-key.js';
import { getOrCreateUser } from '../park/service.js';
import { departureTerms, ExpeditionError, repeatDigKey, rewardQuote, startExpedition, type ExpeditionQuote } from './service.js';

type Prepare = (at?: number) => Ctx;
type Buyer = { id: string; displayName: string };
const expired = 'That departure order expired. Reopen /expedition start. No charge.';
const digest = (value: string) => createHash('sha256').update(value).digest('base64url').slice(0, 20);

// Every delivery of a slash command and every copy of its private preview
// share one ledger key. An active-trip check alone stops working after claim.
function checkOrder(ctx: Ctx, issued: number, token: string) {
  const log = schema.txLog;
  if (ctx.db.select({ id: log.id }).from(log).where(eq(log.purchaseMessageId, 'dig:' + token)).get()) {
    throw new ExpeditionError('This order was already paid. No new charge. Check /expedition status.');
  }
  const clock = ctx.db.select().from(schema.foodOrderClock).get();
  if (!Number.isSafeInteger(issued) || issued <= 0 || clock?.digReleaseAt == null || issued <= clock.digReleaseAt) {
    throw new ExpeditionError(expired);
  }
  return clock;
}

function preview(ctx: Ctx, uid: string, site: string, issued: number, token: string, selection?: ExpeditionQuote) {
  const key = repeatDigKey(ctx, uid);
  const { fee, now, returnsAt, rewardTerms } = departureTerms(ctx, uid, site, selection, !key);
  const duration = returnsAt - now;
  const stamp = digest(JSON.stringify([uid, site, issued, token, key, fee, duration, rewardQuote(rewardTerms)]));
  const customId = `exp:go:${uid}:${site}:${issued.toString(36)}:${token}:${stamp}`;
  return { customId, now, fee, duration, rewardTerms, opening: !key };
}

export function orderDig(ctx: Ctx, uid: string, guild: string | null, site: string, selection: ExpeditionQuote | undefined,
  id: string, issued: number, prepare?: Prepare) {
  if (!id) throw new ExpeditionError(expired);
  const token = digest(id);
  const result = ctx.db.transaction(() => {
    const clock = checkOrder(ctx, issued, token);
    const now = ctx.now();
    const at = { ...ctx, now: () => now };
    const users = schema.users;
    const park = ctx.db.select({ after: users.eggOrdersAfter, retired: users.eggRetiredThrough, review: users.digReviewThrough })
      .from(users).where(eq(users.discordId, uid)).get();
    if (!park) {
      // Anonymous quotes share the egg lifecycle clock. A subsequent opening
      // retires the slash request, and a removal retires the button too.
      if (issued <= Math.max(clock.expiredEggAt ?? 0, clock.lastLifecycleAt ?? 0)) throw new ExpeditionError(expired);
      if (issued > (clock.latestEggAt ?? 0)) {
        ctx.db.update(schema.foodOrderClock).set({ latestEggAt: issued }).where(eq(schema.foodOrderClock.id, 1)).run();
      }
      try { return preview(at, uid, site, issued, token, selection); }
      catch (e) { if (e instanceof ExpeditionError) return e; throw e; }
    }
    if (issued <= (park.retired ?? 0)) throw new ExpeditionError(expired);
    if (issued > (park.after ?? 0)) {
      ctx.db.update(users).set({ eggOrdersAfter: issued }).where(eq(users.discordId, uid)).run();
    }
    const state = parkRequestState(at, uid, issued, true);
    if (state === 'expired') return new ExpeditionError(expired);
    // Unspent requests cannot turn into one-step debits after a cash top-up,
    // a clock correction or another action establishing the park.
    const review = issued <= (park.review ?? 0);
    const remember = () => {
      if (!review) ctx.db.update(users).set({ digReviewThrough: issued }).where(eq(users.discordId, uid)).run();
    };
    try {
      if (review || state === 'review') {
        remember();
        return preview(at, uid, site, issued, token, selection);
      }
      return startExpedition(at, uid, site, guild, selection ?? 'typed-site', prepare, 'dig:' + token);
    } catch (e) {
      if (!(e instanceof ExpeditionError || e instanceof InsufficientFundsError)) throw e;
      remember();
      return e;
    }
  }, { behavior: 'immediate' });
  if (result instanceof Error) throw result;
  return result;
}

export function confirmDig(ctx: Ctx, buyer: Buyer, guild: string | null, customId: string, prepare?: Prepare) {
  const [, , uid, site, time, token] = customId.split(':');
  const issued = Number.parseInt(time, 36);
  if (buyer.id !== uid || !/^[\w-]{20}$/.test(token)) throw new ExpeditionError(expired);
  return ctx.db.transaction(() => {
    const clock = checkOrder(ctx, issued, token);
    const now = ctx.now();
    const at = { ...ctx, now: () => now };
    const quote = preview(at, uid, site, issued, token);
    if (quote.customId !== customId) throw new ExpeditionError('The park, trip or departure terms changed. Reopen /expedition start. No charge.');
    if (quote.opening) {
      if (issued > (clock.latestEggAt ?? 0) || issued <= Math.max(clock.expiredEggAt ?? 0, clock.lastLifecycleAt ?? 0)) {
        throw new ExpeditionError(expired);
      }
      getOrCreateUser(at, uid, buyer.displayName);
    }
    return startExpedition(at, uid, site, guild, { fee: quote.fee, duration: quote.duration,
      rewards: rewardQuote(quote.rewardTerms) }, prepare, 'dig:' + token);
  }, { behavior: 'immediate' });
}
