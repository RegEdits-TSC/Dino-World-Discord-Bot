import { escapeMoment, hungerAgeMs } from '../../core/clock.js';
import { dayIndex } from '../../core/world.js';
import { clockDino, habitatChange } from '../park/clock-state.js';
import { withIncomeChange } from '../park/income.js';
import { sum, and, eq, gt, inArray, lt, lte, or } from 'drizzle-orm';
import { schema } from '../../core/db/index.js';
import type { TradeSide } from '../../core/db/schema.js';
import type { Ctx } from '../../core/context.js';
import { getSpecies } from '../../data/species/index.js';
import { locksFor, type LockReason } from '../../core/locks.js';
import { consumeFoodListings, requireListings } from './listings.js';
import { TradeError, sideItemCount } from './validate.js';
import { FOODS, type FoodId } from '../../data/foods.js';
import { TRADE_MIN_RATING, TRADE_DAILY_CAP, TRADE_MAX_ITEMS_PER_SIDE, TRADE_EXPIRY_MS } from '../../data/trade.js';
import { recomputeRating } from '../park/rating.js';
import { recordSpeciesSeen } from '../../core/species-seen.js';
import { rollDailyQuests } from '../daily/service.js';
import { rollSeason, stampSeasonBadge, trackSeasonAction } from '../daily/season.js';

export { TradeError } from './validate.js';
export type Trade = typeof schema.trades.$inferSelect;

// The stored parkRating IS the live rating (maintained by every recompute-triggering action, unlike
// ratingHighWater). Read it directly — do NOT recompute here.
export function liveRating(ctx: Ctx, userId: string): number {
  return ctx.db.select({ rating: schema.users.parkRating }).from(schema.users)
    .where(eq(schema.users.discordId, userId)).get()?.rating ?? 0;
}

function validateAmounts(side: TradeSide): void {
  if (sideItemCount(side) > TRADE_MAX_ITEMS_PER_SIDE) throw new TradeError(`At most ${TRADE_MAX_ITEMS_PER_SIDE} items per side.`);
  if (!Number.isSafeInteger(side.cash) || side.cash < 0) throw new TradeError('Cash must be a nonnegative whole amount.');
  for (const [foodId, qty] of Object.entries(side.foods)) {
    if (!(Object.hasOwn(FOODS, foodId))) throw new TradeError('Unknown food in trade.');
    if (!Number.isSafeInteger(qty) || qty <= 0) throw new TradeError('Food amounts must be positive integers.');
  }
}

// Gifts and requests may leave one side empty. Never reserve an offer slot
// or notify another player when neither side contains any assets.
export function requireTradeAssets(offer: TradeSide, request: TradeSide) {
  validateAmounts(offer);
  validateAmounts(request);
  if (!offer.cash && !request.cash && !sideItemCount(offer) && !sideItemCount(request)) {
    throw new TradeError('Give or request cash, food, an egg or a dinosaur before sending an offer.');
  }
}

// Verify a user owns every dino/egg in a side, none Mythic, none escrowed, no escaped dino, and has the cash/food.
// forTradeId waives EXACTLY ONE lock: the named trade's own escrow, because at accept time the offer side is
// locked BY THAT TRADE — expected, not an exploit. Every other reason still rejects. This must stay scoped to a
// single trade id rather than a blanket skip: escrow now carries a second reason, and a blanket skip would let
// acceptTrade transfer a dino whose unclaimed breeding is still in flight — which src/core/db/schema.ts's
// `breedings` note ("their parents are locked, so they cannot vanish mid-flight") relies on being impossible.
export function verifySide(ctx: Ctx, userId: string, side: TradeSide, opts: { forTradeId?: number } = {}): void {
  validateAmounts(side);
  const user = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, userId)).get();
  if (!user) throw new TradeError('Unknown user.');
  if (user.cash < side.cash) throw new TradeError('Not enough cash for the trade.');
  const inv = ctx.economy.getFoodInventory(userId);
  for (const [foodId, qty] of Object.entries(side.foods)) {
    if ((inv[foodId as FoodId] ?? 0) < qty)
      throw new TradeError(`Not enough ${FOODS[foodId as FoodId].name} for the trade.`);
  }
  // One batched lock read for the whole side — never one per id.
  const locks = locksFor(ctx, userId);
  // Undefined forTradeId waives nothing: `r.tradeId === undefined` is never true for a real row.
  const escrowed = (r: LockReason | undefined): boolean =>
    r !== undefined && !(r.kind === 'trade' && r.tradeId === opts.forTradeId);
  for (const id of side.dinoIds) {
    const row = ctx.db.select({ dino: schema.dinos, lot: schema.lots }).from(schema.dinos)
      .leftJoin(schema.lots, and(eq(schema.dinos.lotId, schema.lots.id), eq(schema.lots.userId, userId)))
      .where(and(eq(schema.dinos.id, id), eq(schema.dinos.userId, userId))).get();
    if (!row) throw new TradeError(`You do not own dino #${id}.`);
    const d = row.dino;
    if (escrowed(locks.dinos.get(id))) throw new TradeError(`Dino #${id} is already in a pending trade or breeding.`);
    if (escapeMoment(clockDino(d, row.lot), ctx.now()) !== null) throw new TradeError(`Dino #${id} has escaped — rescue it first.`);
    if (getSpecies(d.speciesId).rarity === 'mythic') throw new TradeError('Mythics cannot be traded.');
  }
  for (const id of side.eggIds) {
    const e = ctx.db.select().from(schema.eggs).where(and(eq(schema.eggs.id, id), eq(schema.eggs.userId, userId))).get();
    if (!e) throw new TradeError(`You do not own egg #${id}.`);
    if (escrowed(locks.eggs.get(id))) throw new TradeError(`Egg #${id} is already in a pending trade.`);
    if (e.rarity === 'mythic') throw new TradeError('Mythic eggs cannot be traded.');
    if (e.incubationStartedAt !== null) throw new TradeError(`Egg #${id} is incubating — it cannot be traded.`);
  }
}

export function createTrade(ctx: Ctx, fromUser: string, toUser: string, offer: TradeSide, request: TradeSide): Trade {
  requireTradeAssets(offer, request);
  return ctx.db.transaction(() => {
    if (fromUser === toUser) throw new TradeError('You cannot trade with yourself.');
    if (liveRating(ctx, fromUser) < TRADE_MIN_RATING) throw new TradeError('You need a 4★ park rating to trade.');
    if (liveRating(ctx, toUser) < TRADE_MIN_RATING) throw new TradeError('That player needs a 4★ park rating to trade.');
    const since = ctx.now() - TRADE_EXPIRY_MS;
    const recent = ctx.db.select().from(schema.trades)
      .where(and(eq(schema.trades.fromUser, fromUser), gt(schema.trades.createdAt, since))).all().length;
    const usage = schema.personalOfferUsage;
    const former = ctx.db.select({ n: sum(usage.quantity) }).from(usage)
      .where(and(eq(usage.userId, fromUser), gt(usage.offeredAt, since))).get();
    if (recent + Number(former?.n ?? 0) >= TRADE_DAILY_CAP) throw new TradeError(`You can only start ${TRADE_DAILY_CAP} trades per day.`);
    verifySide(ctx, fromUser, offer);
    requireListings(ctx, toUser, request);
    // Inserting the pending row IS the lock: locksFor (src/core/locks.ts) derives escrow
    // from this row, so there is nothing to flip on the dino/egg.
    return ctx.db.insert(schema.trades).values({
      fromUser, toUser, offer, request, status: 'pending', createdAt: ctx.now(),
    }).returning().get();
  }, { behavior: 'immediate' });
}

// Move one side's dinos/eggs to their new owner: unassigned (no lot) and flagged via_trade
// (via_trade items sell for 0 shards — closes the sell-for-shards alt-funnel through trading).
function moveItems(ctx: Ctx, side: TradeSide, toUser: string): void {
  if (side.dinoIds.length) {
    // Credit the RECIPIENT's dex before the ownership change: a traded dino is a
    // species that player now owns, and nothing else on this path records it. Read
    // first — after the update below these rows belong to toUser and the id list is
    // the only handle back to which species just moved.
    const moving = ctx.db.select().from(schema.dinos)
      .where(inArray(schema.dinos.id, side.dinoIds)).all();
    for (const d of moving) {
      recordSpeciesSeen(ctx, toUser, d.speciesId);
      ctx.db.update(schema.dinos).set({
        userId: toUser, tradeListed: false, lotId: null, viaTrade: true,
        storedHungerAgeMs: hungerAgeMs(d, ctx.now()), habitatClock: habitatChange(ctx, d, ctx.now()),
      }).where(eq(schema.dinos.id, d.id)).run();
    }
  }
  // Eggs are deliberately NOT credited: eggs.speciesId is nullable (a wild egg rolls
  // its species at hatch), and hatchEgg credits the hatcher itself.
  if (side.eggIds.length) ctx.db.update(schema.eggs)
    .set({ userId: toUser, tradeListed: false, viaTrade: true })
    .where(inArray(schema.eggs.id, side.eggIds)).run();
}

function participantTrade(ctx: Ctx, userId: string, tradeId: number): Trade {
  const trade = ctx.db.select().from(schema.trades).where(eq(schema.trades.id, tradeId)).get();
  if (!trade || (trade.toUser !== userId && trade.fromUser !== userId)) throw new TradeError('No such trade.');
  return trade;
}

// Called inside the acceptance transaction. Both directions and all guilds share one allowance.
function claimTradeCredit(ctx: Ctx, trade: Trade): boolean {
  const { offer, request } = trade;
  const foods = new Set([...Object.keys(offer.foods), ...Object.keys(request.foods)]);
  const moves = offer.dinoIds.length || request.dinoIds.length || offer.eggIds.length || request.eggIds.length
    || offer.cash !== request.cash || [...foods].some(id => (offer.foods[id] ?? 0) !== (request.foods[id] ?? 0));
  if (!moves) return false;
  const day = dayIndex(ctx.now());
  const [firstUser, secondUser] = [trade.fromUser, trade.toUser].sort();
  const pairs = schema.tradeCreditPairs;
  // Keep yesterday too so a clock correction across midnight cannot reopen its allowance.
  ctx.db.delete(pairs).where(lt(pairs.day, day - 1)).run();
  return ctx.db.insert(pairs).values({ day, firstUser, secondUser }).onConflictDoNothing().run().changes === 1;
}

export function acceptTrade(context: Ctx, userId: string, tradeId: number): Trade {
  return context.db.transaction(() => {
    // Pin the period, transfer and award to the instant this writer acquired the trade.
    const acceptedAt = context.now();
    const ctx = { ...context, now: () => acceptedAt };
    const trade = participantTrade(ctx, userId, tradeId);
    if (trade.status !== 'pending') throw new TradeError('That trade is no longer open.');
    if (trade.toUser !== userId) throw new TradeError('Only the recipient can accept this trade.');
    if (trade.createdAt + TRADE_EXPIRY_MS <= ctx.now()) throw new TradeError('That trade has expired.');
    // Validate inside the same writer transaction as ownership transfer.
    // The offer's items are locked BY THIS trade → waive that one lock and nothing else, so a second
    // pending trade or an unclaimed breeding still blocks the transfer. The request side is verified
    // with no waiver at all.
    verifySide(ctx, trade.fromUser, trade.offer, { forTradeId: trade.id });
    verifySide(ctx, trade.toUser, trade.request);
    if (liveRating(ctx, trade.fromUser) < TRADE_MIN_RATING || liveRating(ctx, trade.toUser) < TRADE_MIN_RATING)
      throw new TradeError('Both players must be at 4★ to complete the trade.');
    const earnsCredit = claimTradeCredit(ctx, trade);
    if (earnsCredit && ctx.config.modules.daily) {
      for (const owner of [trade.fromUser, trade.toUser]) {
        rollDailyQuests(ctx, owner);
        rollSeason(ctx, owner);
      }
    }
    const owners = trade.offer.dinoIds.length || trade.request.dinoIds.length ? [trade.fromUser, trade.toUser] : [];
    const done = withIncomeChange(ctx, owners, () => {
      moveItems(ctx, trade.offer, trade.toUser);      // offer → recipient
      moveItems(ctx, trade.request, trade.fromUser);  // request → sender
      // cash/food net: sender pays offer.*, receives request.*; recipient the inverse (sums to zero → no money created)
      const foodNet = (get: TradeSide, give: TradeSide): Partial<Record<FoodId, number>> => {
        const out: Record<string, number> = {};
        for (const [id, q] of Object.entries(get.foods)) out[id] = (out[id] ?? 0) + q;
        for (const [id, q] of Object.entries(give.foods)) out[id] = (out[id] ?? 0) - q;
        for (const id of Object.keys(out)) if (out[id] === 0) delete out[id];
        return out;
      };
      consumeFoodListings(ctx, trade.fromUser, trade.offer);
      consumeFoodListings(ctx, trade.toUser, trade.request);
      ctx.economy.apply(trade.fromUser, { cash: trade.request.cash - trade.offer.cash, foods: foodNet(trade.request, trade.offer) }, `trade:${trade.id}`, ctx.now());
      ctx.economy.apply(trade.toUser, { cash: trade.offer.cash - trade.request.cash, foods: foodNet(trade.offer, trade.request) }, `trade:${trade.id}`, ctx.now());
      if (earnsCredit) {
        trackSeasonAction(ctx, trade.fromUser, 'trades_completed', 1);
        trackSeasonAction(ctx, trade.toUser, 'trades_completed', 1);
        // Preserve the existing sender-side ordinary badge check when daily is disabled.
        if (!ctx.config.modules.daily) stampSeasonBadge(ctx, trade.fromUser);
      }
      return ctx.db.update(schema.trades).set({ status: 'accepted', resolvedAt: ctx.now() })
        .where(eq(schema.trades.id, tradeId)).returning().get();
    });
    recomputeRating(ctx, trade.fromUser);
    recomputeRating(ctx, trade.toUser);
    return done;
  }, { behavior: 'immediate' });
}

// Closing the trade IS the unlock: locksFor only counts pending, unexpired rows.
function closeTrade(ctx: Ctx, trade: Trade, status: 'declined' | 'cancelled'): void {
  const t = schema.trades;
  const result = ctx.db.update(t).set({ status, resolvedAt: ctx.now() })
    .where(and(eq(t.id, trade.id), eq(t.status, 'pending'))).run();
  if (!result.changes) throw new TradeError('That trade is no longer open.');
}

export function declineTrade(ctx: Ctx, userId: string, tradeId: number): string {
  const t = participantTrade(ctx, userId, tradeId);
  if (t.status !== 'pending') throw new TradeError('That trade is no longer open.');
  if (t.toUser !== userId) throw new TradeError('Only the recipient can decline.');
  closeTrade(ctx, t, 'declined');
  return t.fromUser;
}

export function cancelTrade(ctx: Ctx, userId: string, tradeId: number): void {
  const t = participantTrade(ctx, userId, tradeId);
  if (t.status !== 'pending') throw new TradeError('That trade is no longer open.');
  if (t.fromUser !== userId) throw new TradeError('Only the sender can cancel.');
  closeTrade(ctx, t, 'cancelled');
}

// No longer load-bearing for escrow: locksFor (src/core/locks.ts) evaluates expiry
// at read time, so a stale lock cannot exist. This only flips status for /trade list
// and history, and callers no longer have to sweep before reading a lock.
export function expireStale(ctx: Ctx, userId: string): void {
  const now = ctx.now();
  const t = schema.trades;
  ctx.db.update(t).set({ status: 'expired', resolvedAt: now }).where(and(
    eq(t.status, 'pending'), lte(t.createdAt, now - TRADE_EXPIRY_MS), or(eq(t.fromUser, userId), eq(t.toUser, userId)),
  )).run();
}

export function listTrades(ctx: Ctx, userId: string): Trade[] {
  const t = schema.trades;
  return ctx.db.select().from(t).where(and(eq(t.status, 'pending'), or(eq(t.fromUser, userId), eq(t.toUser, userId)))).all();
}
