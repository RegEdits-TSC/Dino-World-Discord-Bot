import { createHash } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import type { Ctx } from '../../core/context.js';
import { schema } from '../../core/db/index.js';
import { InsufficientFundsError } from '../../core/economy.js';
import type { Rarity } from '../../data/types.js';
import { parkControlKey, parkRequestState } from '../park/control-key.js';
import { fullIncubator } from '../hatchery/service.js';
import { getOrCreateUser } from '../park/service.js';
import { checkEggOrderDate, checkEggReceipt, EggReceiptError } from './purchase.js';
import { buyEgg, dailyEggOffers, eggPriceAt, notInRotation, previewShopEgg, ShopError } from './service.js';

type Buyer = { id: string; displayName: string };
type Prepare = (at?: number) => Ctx;

interface Quote {
  park: string;
  price: number;
  storage: boolean;
  token: string;
}

// An unopened quote binds only the command's own Discord time. A removal
// closes every outstanding anonymous quote, even if the removal was delayed.
function checkUnopened(ctx: Ctx, issued: number) {
  const clock = ctx.db.select().from(schema.foodOrderClock).get();
  if (!Number.isSafeInteger(issued) || clock?.eggReleaseAt == null || issued > (clock.latestEggAt ?? 0)
    || issued <= Math.max(clock.expiredEggAt ?? 0, clock.lastLifecycleAt ?? 0, clock.eggReleaseAt)) {
    throw new EggReceiptError(expired);
  }
}

const expired = 'That order has expired. Open /shop egg again. No charge.';

function prepareBuyer(ctx: Ctx, buyer: Buyer, prepare?: Prepare) {
  const now = ctx.now();
  const progress = prepare?.(now);
  const at = { ...(progress ?? ctx), now: () => now };
  progress?.preparePlayerProgress?.(at, buyer.id);
  return at;
}

// The command, every copy of its private quote and any later storage warning
// share one ledger key, independent of the IDs of the reply messages.
function pay(ctx: Ctx, buyer: Buyer, rarity: Rarity, quote: Quote, prepare?: Prepare) {
  const at = prepareBuyer(ctx, buyer, prepare);
  try {
    return buyEgg(at, buyer.id, rarity, { ...quote, messageId: 'egg:' + quote.token });
  } catch (error) {
    // A normal shortfall keeps the explicitly opened park. A technical
    // failure rolls back everything, including the opening and the receipt.
    if (error instanceof InsufficientFundsError) return error;
    throw error;
  }
}

export function directEgg(ctx: Ctx, buyer: Buyer, rarity: Rarity, id: string, issued: number, prepare?: Prepare) {
  if (!id || !Number.isSafeInteger(issued) || issued <= 0) throw new EggReceiptError(expired);
  const token = createHash('sha256').update(id).digest('base64url').slice(0, 22);
  const result = ctx.db.transaction(() => {
    checkEggReceipt(ctx, buyer.id, 'egg:' + token);
    const now = ctx.now();
    const at = { ...ctx, now: () => now };
    const clock = schema.foodOrderClock;
    const boundary = ctx.db.select().from(clock).get();
    if (boundary?.eggReleaseAt == null || issued <= boundary.eggReleaseAt) throw new EggReceiptError(expired);
    const users = schema.users;
    const park = ctx.db.select({ after: users.eggOrdersAfter, retired: users.eggRetiredThrough, review: users.eggReviewThrough }).from(users).where(eq(users.discordId, buyer.id)).get();
    if (!park) {
      if (issued <= Math.max(boundary.expiredEggAt ?? 0, boundary.lastLifecycleAt ?? 0)) throw new EggReceiptError(expired);
      // A bare command must never recreate a deleted account. Keep only an
      // anonymous timestamp so a delayed park opening cannot promote this quote.
      ctx.db.insert(clock).values({ id: 1, latestEggAt: issued })
        .onConflictDoUpdate({ target: clock.id, set: { latestEggAt: issued },
          setWhere: sql`coalesce(${clock.latestEggAt}, 0) < ${issued}` }).run();
      if (!dailyEggOffers(0, now).includes(rarity)) return new ShopError(notInRotation(rarity));
      return { token, price: eggPriceAt(rarity, now), park: `n.${issued}`, full: null };
    }
    if (issued <= (park.retired ?? 0)) throw new EggReceiptError(expired);
    // Paid orders have exact receipt keys. Only unspent requests need a
    // conservative confirmation on a later delivery, even if a slot opens.
    const review = issued <= (park.review ?? 0);
    const remember = (unspent: boolean) => {
      const after = Math.max(issued, park.after ?? 0);
      const through = unspent && !review ? issued : park.review;
      if (after !== park.after || through !== park.review) {
        ctx.db.update(users).set({ eggOrdersAfter: after, eggReviewThrough: through })
          .where(eq(users.discordId, buyer.id)).run();
      }
    };
    // Only a park-bound button proves a particular quote predates the Hub.
    // A later review timestamp must never revive an expired slash command.
    const state = parkRequestState(ctx, buyer.id, issued, true);
    if (state === 'expired') {
      // Remember the observation for deletion without making it a quote.
      remember(false);
      return new EggReceiptError(expired);
    }
    try { checkEggOrderDate(ctx, buyer.id, now); }
    catch (error) {
      if (!(error instanceof EggReceiptError)) throw error;
      // A blocked order must also be retired if the player deletes the park.
      // No gameplay preparation, debit or credit while behind the saved date.
      remember(true);
      return error;
    }
    let terms: ReturnType<typeof previewShopEgg>;
    try { terms = previewShopEgg(at, buyer.id, rarity); }
    catch (error) {
      if (!(error instanceof ShopError)) throw error;
      // As before, a normal verified one-step attempt opens today's board
      // even when the requested rarity has rotated out. Never do so on retry.
      if (!review && state === 'current' && !fullIncubator(at, buyer.id)) prepareBuyer(at, buyer, prepare);
      remember(true);
      return error;
    }
    if (review || state === 'review' || terms.full) {
      remember(true);
      return { ...terms, token };
    }
    const paid = pay(at, buyer, rarity, { ...terms, token, storage: false }, prepare);
    remember(paid instanceof Error);
    return paid;
  }, { behavior: 'immediate' });
  if (result instanceof Error) throw result;
  return result;
}

export function confirmDirectEgg(ctx: Ctx, buyer: Buyer, rarity: Rarity, quote: Quote, prepare?: Prepare) {
  const result = ctx.db.transaction(() => {
    checkEggReceipt(ctx, buyer.id, 'egg:' + quote.token);
    const now = ctx.now();
    checkEggOrderDate(ctx, buyer.id, now);
    const at = { ...ctx, now: () => now };
    const current = parkControlKey(ctx, buyer.id);
    if (!current) {
      // No account existed at preview. Any intervening removal invalidates
      // that anonymous card, even for tied or out-of-order timestamps.
      if (!/^n\.\d+$/.test(quote.park) || quote.storage) throw new EggReceiptError(expired);
      checkUnopened(ctx, Number(quote.park.slice(2)));
      if (!dailyEggOffers(0, now).includes(rarity) || eggPriceAt(rarity, now) !== quote.price) {
        throw new ShopError('The offer changed. Open /shop egg for a fresh price. No charge.');
      }
      getOrCreateUser(at, buyer.id, buyer.displayName);
    } else if (current !== quote.park) {
      throw new EggReceiptError('That order belongs to an earlier park. Open /shop egg again.');
    }
    const terms = previewShopEgg(at, buyer.id, rarity);
    if (terms.price !== quote.price) throw new ShopError(`A ${rarity} egg costs ${terms.price.toLocaleString('en-US')} cash now. Open /shop egg for a fresh price. No charge.`);
    if (terms.full && !quote.storage) return { ...terms, token: quote.token, full: terms.full };
    // Existing private confirmations prepare progress only after payment.
    // The explicitly opened first park still keeps setup on a normal shortfall.
    if (current) return buyEgg(at, buyer.id, rarity, { ...quote, messageId: 'egg:' + quote.token }, prepare);
    return pay(at, buyer, rarity, { ...quote, park: terms.park }, prepare);
  }, { behavior: 'immediate' });
  if (result instanceof Error) throw result;
  return result;
}
