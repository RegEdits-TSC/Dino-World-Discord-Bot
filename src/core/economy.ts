import { and, eq, sql } from 'drizzle-orm';
import { schema, type Db } from './db/index.js';
import { FOODS, type FoodId } from '../data/foods.js';

export interface WalletDelta { cash?: number; shards?: number; foods?: Partial<Record<FoodId, number>> }

export class InsufficientFundsError extends Error {
  /**
   * `needed` is the amount the caller asked for and `held` is the balance at the moment the
   * guard fired, both required. Optional would have been the bug this class exists to fix,
   * re-added by its own default: a throw site that omitted them would compile, and the error
   * would go on withholding exactly the number every catch site wants.
   */
  constructor(
    public wallet: 'cash' | 'food' | 'shards',
    public needed: number,
    public held: number,
    public foodId?: FoodId,
  ) {
    super(foodId ? `Insufficient ${FOODS[foodId].name}` : `Insufficient ${wallet}`);
  }
}

/**
 * The tail every insufficiency message shares. The caller supplies the leading clause naming
 * WHAT was being bought, because only the caller knows it; the numbers live here because they
 * have exactly one definition — the guard that threw. Splitting it this way is what stops a
 * catch site re-deriving a price and disagreeing with the charge that actually failed.
 *
 * 'en-US' is passed explicitly, not left to the host locale: these strings are asserted whole.
 */
export function shortfallLine(e: InsufficientFundsError): string {
  const n = (v: number) => v.toLocaleString('en-US');
  const tail = `you have ${n(e.held)} (${n(e.needed - e.held)} short)`;
  // Food is a count of units, not a currency, so it reads "need 3" where cash reads "costs 3".
  return e.wallet === 'food' ? `need ${n(e.needed)}, ${tail}` : `costs ${n(e.needed)}, ${tail}`;
}

export class ReversalError extends Error {}

export const FEED_BATCH_REASON = 'feed:batch:v1';
export const FEED_REFUND_REASON = 'reverse:feed:batch:v1';
export interface FeedBatch {
  housed: number;
  stored: number;
  foods: Partial<Record<FoodId, number>>;
}

function batchEntries(batch: FeedBatch): [FoodId, number][] {
  if (!batch || Object.keys(batch).length !== 3 || !Number.isSafeInteger(batch.housed) || batch.housed < 0
    || !Number.isSafeInteger(batch.stored) || batch.stored < 0 || batch.housed + batch.stored < 1
    || !batch.foods || typeof batch.foods !== 'object' || Array.isArray(batch.foods)) {
    throw new ReversalError('Invalid Feed All receipt.');
  }
  const entries = Object.entries(batch.foods) as [FoodId, number][];
  if (!entries.length || entries.some(([id, qty]) => !Object.hasOwn(FOODS, id) || !Number.isSafeInteger(qty) || qty <= 0)) {
    throw new ReversalError('Invalid food totals in Feed All receipt.');
  }
  return entries;
}

export function readFeedBatch(row: { reason: string; feedBatch: string | null }): FeedBatch | null {
  if (row.reason !== FEED_BATCH_REASON && row.reason !== FEED_REFUND_REASON) return null;
  let receipt: FeedBatch;
  try { receipt = JSON.parse(row.feedBatch ?? 'null'); }
  catch { throw new ReversalError('Unreadable Feed All receipt.'); }
  batchEntries(receipt);
  return receipt;
}

// The handle drizzle hands a transaction callback. NOT `Db` — a transaction is a narrower
// type, and typing the shared helper's parameter as `Db` will not compile.
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

export class EconomyService {
  constructor(private db: Db) {}

  apply(userId: string, delta: WalletDelta, reason: string, now: number): number {
    return this.db.transaction(tx => this.post(tx, userId, delta, reason, now, null, null, false));
  }

  // Every food debit uses the same balance guard and clamps listed inventory.
  private changeFoods(tx: Tx, userId: string, foodEntries: [FoodId, number][]): void {
    for (const [foodId, qty] of foodEntries) {
      const row = tx.select().from(schema.foodInventory)
        .where(and(eq(schema.foodInventory.userId, userId), eq(schema.foodInventory.foodId, foodId))).get();
      const held = row?.qty ?? 0;
      const next = held + qty;
      if (next < 0) throw new InsufficientFundsError('food', -qty, held, foodId);
      if (row) {
        tx.update(schema.foodInventory).set({ qty: next, listedQty: Math.min(row.listedQty, next) })
          .where(and(eq(schema.foodInventory.userId, userId), eq(schema.foodInventory.foodId, foodId))).run();
      } else {
        tx.insert(schema.foodInventory).values({ userId, foodId, qty: next }).run();
      }
    }
  }

  chargeFeedBatch(userId: string, batch: FeedBatch, now: number): number {
    const entries = batchEntries(batch);
    return this.db.transaction(tx => {
      this.changeFoods(tx, userId, entries.map(([id, qty]) => [id, -qty]));
      return tx.insert(schema.txLog).values({
        userId, reason: FEED_BATCH_REASON, createdAt: now,
        feedBatch: JSON.stringify({ housed: batch.housed, stored: batch.stored, foods: Object.fromEntries(entries) }),
      }).returning({ id: schema.txLog.id }).get().id;
    }, { behavior: 'immediate' });
  }

  // The writer for ordinary wallet movements. Called inside an open transaction by both
  // apply() and reverse() so the balance guards and the audit rows can never diverge.
  // skipBaseRow: true only for reversing a food row — that reversal's cash/shards delta is
  // zero by construction, and writing that empty base row anyway would drop an orphan row
  // into the ledger and leave two new rows for reverse() to choose an id from. apply() always
  // passes false, so its base row is written exactly as before.
  private post(
    tx: Tx, userId: string, delta: WalletDelta, reason: string, now: number,
    reversesId: number | null, note: string | null, skipBaseRow: boolean,
  ): number {
    const { cash = 0, shards = 0, foods = {} } = delta;
    const foodEntries = (Object.entries(foods) as Array<[FoodId, number]>).filter(([, q]) => q !== 0);
    const u = tx.select().from(schema.users)
      .where(eq(schema.users.discordId, userId)).get();
    if (!u) throw new Error(`Unknown user ${userId}`);
    // `cash` and `shards` are SIGNED deltas, negative for a spend, so the amount asked for is
    // the negation. A positive delta cannot push a non-negative balance below zero (both
    // columns carry a CHECK >= 0), so these are only reachable with a negative delta and
    // `needed` is always positive here.
    if (u.cash + cash < 0) throw new InsufficientFundsError('cash', -cash, u.cash);
    if (u.shards + shards < 0) throw new InsufficientFundsError('shards', -shards, u.shards);
    tx.update(schema.users).set({
      cash: sql`${schema.users.cash} + ${cash}`,
      shards: sql`${schema.users.shards} + ${shards}`,
    }).where(eq(schema.users.discordId, userId)).run();
    this.changeFoods(tx, userId, foodEntries);
    let baseId: number | null = null;
    if (!skipBaseRow) {
      const base = tx.insert(schema.txLog)
        .values({ userId, cashDelta: cash, shardsDelta: shards, reason, createdAt: now, reversesId, note })
        .returning().get();
      baseId = base.id;
    }
    let lastFoodId: number | null = null;
    for (const [foodId, qty] of foodEntries) {
      if (skipBaseRow) {
        const row = tx.insert(schema.txLog)
          .values({ userId, foodDelta: qty, foodId, reason, createdAt: now, reversesId, note })
          .returning().get();
        lastFoodId = row.id;
      } else {
        tx.insert(schema.txLog)
          .values({ userId, foodDelta: qty, foodId, reason, createdAt: now, reversesId, note }).run();
      }
    }
    // skipBaseRow is only ever true for a single-food-entry reversal (see reverse() below), so
    // exactly one of these is non-null — but it is asserted rather than assumed. A non-null
    // assertion here would hand the caller a null id on a row that wrote nothing, and
    // adminReverse reports that id to the operator as a completed reversal: a success message
    // for money that never moved. Throwing turns the same impossible state into a visible
    // failure. Reachable only by a food row whose quantity is zero, which apply() cannot
    // create — its own zero filter drops the entry before the row is ever written.
    if (baseId !== null) return baseId;
    if (lastFoodId !== null) return lastFoodId;
    throw new Error(`Ledger write for ${reason} recorded no row.`);
  }

  // Reverses one ledger row by posting its opposite as a NEW row. tx_log is append-only: the
  // target is never edited, and "already reversed?" is derived by looking for a row that
  // points at it. Read, guard and both writes share one transaction, and better-sqlite3 is
  // synchronous with no suspension point between them, so a double reversal is structurally
  // impossible rather than checked by convention.
  reverse(txId: number, now: number, note?: string): { targetId: number; reversalId: number } {
    return this.db.transaction((tx) => {
      const target = tx.select().from(schema.txLog).where(eq(schema.txLog.id, txId)).get();
      if (!target) throw new ReversalError(`No transaction #${txId}.`);
      // Reversals are terminal. Reversing a reversal is coherent double-entry, but it would
      // leave the target still pointed at by a row while the player is, on net, charged —
      // so the derived flag would report "reversed" and be wrong.
      if (target.reversesId !== null) {
        throw new ReversalError(`#${txId} is itself a reversal, and reversals are terminal.`);
      }
      const existing = tx.select().from(schema.txLog)
        .where(eq(schema.txLog.reversesId, txId)).get();
      if (existing) throw new ReversalError(`#${txId} was already reversed by #${existing.id}.`);

      const batch = readFeedBatch(target);
      if (batch) {
        this.changeFoods(tx, target.userId, Object.entries(batch.foods) as [FoodId, number][]);
        const refund = tx.insert(schema.txLog).values({
          userId: target.userId, reason: FEED_REFUND_REASON, feedBatch: target.feedBatch,
          reversesId: target.id, createdAt: now, note: note ?? null,
        }).returning({ id: schema.txLog.id }).get();
        return { targetId: target.id, reversalId: refund.id };
      }
      // Legacy single-asset rows still reverse independently.
      const isFoodRow = target.foodId !== null;
      const delta: WalletDelta = isFoodRow
        ? { foods: { [target.foodId as FoodId]: -target.foodDelta } }
        : { cash: -target.cashDelta, shards: -target.shardsDelta };

      const reversalId = this.post(tx, target.userId, delta, 'reverse', now, target.id, note ?? null, isFoodRow);
      return { targetId: target.id, reversalId };
    }, { behavior: 'immediate' });
  }

  getFoodInventory(userId: string): Partial<Record<FoodId, number>> {
    const rows = this.db.select().from(schema.foodInventory)
      .where(eq(schema.foodInventory.userId, userId)).all();
    const out: Partial<Record<FoodId, number>> = {};
    for (const r of rows) if (r.qty > 0) out[r.foodId as FoodId] = r.qty;
    return out;
  }
}
