import { describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { makeCtx } from './harness.js';
import { schema } from '../src/core/db/index.js';
import { readStat } from '../src/core/stats.js';
import { DAY_MS } from '../src/core/clock.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { createTrade, acceptTrade, declineTrade, cancelTrade } from '../src/modules/trading/service.js';
import { setAvailability } from '../src/modules/trading/listings.js';
import { adminReset } from '../src/modules/admin/service.js';
import type { TradeSide } from '../src/core/db/schema.js';

const empty: TradeSide = { cash: 0, foods: {}, dinoIds: [], eggIds: [] };

describe('daily trade credit for a pair', () => {
  it('credits the first real movement across directions, protects gifts, and reopens at UTC midnight', () => {
    const ctx = makeCtx({ nowMs: DAY_MS - 1 });
    for (const user of ['a', 'b', 'c']) getOrCreateUser(ctx, user, user);
    const credit = (user: string) => readStat(ctx, user, 'trades_completed');
    const deal = (from: string, to: string, offer: TradeSide, request: TradeSide = empty) => {
      // This fixture isolates rewards from the facilities needed to maintain a 4-star park.
      ctx.db.update(schema.users).set({ parkRating: 410 }).run();
      return acceptTrade(ctx, to, createTrade(ctx, from, to, offer, request).id);
    };
    const equal = { ...empty, cash: 2, foods: { fish: 1 } };
    setAvailability(ctx, 'b', 'food:fish', 1);
    deal('a', 'b', equal, equal);
    expect([credit('a'), credit('b')]).toEqual([0, 0]);
    const gift = { ...empty, cash: 7 };
    deal('b', 'a', gift);
    deal('a', 'b', gift);
    expect([credit('a'), credit('b')]).toEqual([1, 1]);
    expect(ctx.db.select({ cash: schema.users.cash }).from(schema.users).all()).toEqual([{ cash: 500 }, { cash: 500 }, { cash: 500 }]);
    deal('c', 'a', gift);
    expect([credit('a'), credit('b'), credit('c')]).toEqual([2, 1, 1]);
    adminReset(ctx, 'b');
    deal('b', 'a', gift);
    expect([credit('a'), credit('b')]).toEqual([2, 0]);
    ctx.setNow(DAY_MS);
    deal('a', 'b', gift);
    expect([credit('a'), credit('b')]).toEqual([3, 1]);
    ctx.setNow(DAY_MS - 1);
    deal('b', 'a', gift);
    expect([credit('a'), credit('b')]).toEqual([3, 1]);
    ctx.setNow(3 * DAY_MS);
    deal('a', 'b', gift);
    expect(ctx.db.select().from(schema.tradeCreditPairs).all()).toEqual([{ day: 3, firstUser: 'a', secondUser: 'b' }]);
  });

  it.each(['cancel', 'decline'])('keeps the settled transfer if acceptance wins a concurrent %s', action => {
    const ctx = makeCtx();
    for (const user of ['a', 'b']) getOrCreateUser(ctx, user, user);
    ctx.db.update(schema.users).set({ parkRating: 410 }).run();
    const trade = createTrade(ctx, 'a', 'b', { ...empty, cash: 2 }, empty);
    const update = ctx.db.update.bind(ctx.db);
    // Interleave the acceptance after the close read the pending state and before its write.
    const spy = vi.spyOn(ctx.db, 'update').mockImplementationOnce(table => {
      acceptTrade(ctx, 'b', trade.id);
      return update(table);
    });
    try {
      expect(() => action === 'cancel' ? cancelTrade(ctx, 'a', trade.id) : declineTrade(ctx, 'b', trade.id)).toThrow(/no longer open/);
      expect(ctx.db.select().from(schema.trades).get()?.status).toBe('accepted');
      expect(readStat(ctx, 'a', 'trades_completed')).toBe(1);
    } finally { spy.mockRestore(); }
  });

  it('rolls back the daily allowance if a later transfer write fails', () => {
    const ctx = makeCtx();
    for (const user of ['a', 'b']) getOrCreateUser(ctx, user, user);
    ctx.db.update(schema.users).set({ parkRating: 410 }).run();
    const trade = createTrade(ctx, 'a', 'b', { ...empty, cash: 2 }, empty);
    ctx.db.$client.exec("CREATE TRIGGER interrupted BEFORE UPDATE OF park_rating ON users WHEN NEW.discord_id='b' BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END");
    expect(() => acceptTrade(ctx, 'b', trade.id)).toThrow(/synthetic failure/);
    expect(ctx.db.select().from(schema.tradeCreditPairs).all()).toEqual([]);
    expect(readStat(ctx, 'a', 'trades_completed')).toBe(0);
    expect(ctx.db.select().from(schema.trades).where(eq(schema.trades.id, trade.id)).get()?.status).toBe('pending');
    ctx.db.$client.exec('DROP TRIGGER interrupted');
    acceptTrade(ctx, 'b', trade.id);
    expect(readStat(ctx, 'a', 'trades_completed')).toBe(1);
    expect(readStat(ctx, 'b', 'trades_completed')).toBe(1);
  });
});
