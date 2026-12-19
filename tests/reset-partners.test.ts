import { seedTradeParks } from './trade-park.js';
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { makeCtx } from './harness.js';
import { schema } from '../src/core/db/index.js';
import { TRADE_EXPIRY_MS, TRADE_MIN_RATING } from '../src/data/trade.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { createTrade, acceptTrade, liveRating } from '../src/modules/trading/service.js';
import { adminReset, adminReverse } from '../src/modules/admin/service.js';
import { duelRecord } from '../src/modules/duels/service.js';

const empty = { cash: 0, foods: {}, eggIds: [], dinoIds: [] };
const gift = { ...empty, cash: 10 };

function parks() {
  const ctx = makeCtx({ nowMs: 1_000 });
  for (const id of ['sender', 'recipient', 'third']) getOrCreateUser(ctx, id, id);
  seedTradeParks(ctx);
  return ctx;
}

describe('other parks after an owner reset', () => {
  it.each([-1, 0])('counts only live offers in reset history at expiry offset %i', offset => {
    const ctx = parks();
    createTrade(ctx, 'sender', 'recipient', gift, empty);
    createTrade(ctx, 'recipient', 'third', gift, empty);
    ctx.setNow(1_000 + TRADE_EXPIRY_MS + offset);
    adminReset(ctx, 'recipient');
    const changes = ctx.db.select().from(schema.ownerActions).get()!.changes;
    expect(changes['Pending offers']).toEqual(offset < 0 ? [2, 0] : undefined);
    expect(changes['Outgoing offers used (24h)']).toEqual(offset < 0 ? [1, 0] : undefined);
  });

  it.each([false, true])('records outgoing usage even with no pending deals (partner reset %s)', resetPartner => {
    const ctx = parks();
    const deal = createTrade(ctx, 'sender', 'recipient', gift, empty);
    acceptTrade(ctx, 'recipient', deal.id);
    if (resetPartner) adminReset(ctx, 'recipient');
    adminReset(ctx, 'sender');
    const row = ctx.db.select().from(schema.ownerActions).where(eq(schema.ownerActions.userId, 'sender')).get()!;
    expect(row.changes['Outgoing offers used (24h)']).toEqual([1, 0]);
    expect(row.changes['Pending offers']).toBeUndefined();
    expect(JSON.stringify(row)).not.toContain('recipient');
  });

  it('does not count a completed offer at the exact rolling cutoff', () => {
    const ctx = parks();
    const deal = createTrade(ctx, 'sender', 'recipient', gift, empty);
    acceptTrade(ctx, 'recipient', deal.id);
    ctx.setNow(ctx.now() + TRADE_EXPIRY_MS);
    adminReset(ctx, 'sender');
    expect(ctx.db.select().from(schema.ownerActions).get()!.changes['Outgoing offers used (24h)']).toBeUndefined();
  });

  it('keeps the sender’s rolling allowance for accepted and pending offers, without double counting', () => {
    const ctx = parks();
    const deal = createTrade(ctx, 'sender', 'recipient', gift, empty);
    acceptTrade(ctx, 'recipient', deal.id);
    seedTradeParks(ctx);
    createTrade(ctx, 'sender', 'recipient', gift, empty);
    createTrade(ctx, 'sender', 'third', gift, empty);
    const fourth = () => createTrade(ctx, 'sender', 'third', gift, empty);
    expect(fourth).toThrow(/3 trades/);
    adminReset(ctx, 'recipient');
    adminReset(ctx, 'recipient');
    expect(fourth).toThrow(/3 trades/);
    expect(ctx.db.select().from(schema.trades).all()).toHaveLength(1);
    expect(ctx.db.select().from(schema.personalOfferUsage).all()).toEqual([
      { userId: 'sender', offeredAt: 1_000, quantity: 2 },
    ]);
    adminReset(ctx, 'third');
    expect(ctx.db.select().from(schema.personalOfferUsage).get()?.quantity).toBe(3);
    seedTradeParks(ctx);
    ctx.setNow(1_000 + TRADE_EXPIRY_MS - 1);
    expect(fourth).toThrow(/3 trades/);
    ctx.setNow(1_000 + TRADE_EXPIRY_MS);
    expect(fourth).not.toThrow();
  });

  it('keeps both signed entries and reversal links but removes deal details and related notes', () => {
    const ctx = parks();
    const deal = createTrade(ctx, 'sender', 'recipient', gift, empty);
    acceptTrade(ctx, 'recipient', deal.id);
    const rows = () => ctx.db.select().from(schema.txLog).all();
    const original = rows().find(row => row.userId === 'recipient' && row.reason === 'trade:' + deal.id)!;
    adminReverse(ctx, 'recipient', original.id, 'private deal note');
    const unrelated = ctx.economy.apply('third', { cash: 3 }, 'collect', 10);
    adminReverse(ctx, 'third', unrelated, 'unrelated note');
    const before = rows().map(row => [row.id, row.userId, row.cashDelta, row.reversesId]);
    adminReset(ctx, 'sender');
    const after = rows();
    expect(after.slice(0, before.length).map(row => [row.id, row.userId, row.cashDelta, row.reversesId])).toEqual(before);
    expect(after.filter(row => row.reason === 'trade').map(row => row.cashDelta).sort((a, b) => a - b)).toEqual([-10, 10]);
    expect(after.find(row => row.reversesId === original.id)?.note).toBeNull();
    expect(after.find(row => row.reversesId === unrelated)?.note).toBe('unrelated note');
    expect(ctx.db.select().from(schema.tradeCreditPairs).all()).toHaveLength(1);
    expect(() => adminReverse(ctx, 'recipient', original.id)).toThrow(/already reversed/);
    expect(ctx.db.$client.pragma('foreign_key_check')).toEqual([]);
  });

  it('retains the other player’s perspective once, including both roles and draws', () => {
    const ctx = parks();
    const add = (challengerId: string, defenderId: string, result: 'win' | 'loss' | 'draw', eloDelta: number, at: number) =>
      ctx.db.insert(schema.duels).values({ challengerId, defenderId, mode: 'ghost', result, eloDelta, createdAt: at }).run();
    add('recipient', 'sender', 'win', 16, 1);
    add('sender', 'recipient', 'win', 9, 2);
    add('recipient', 'sender', 'draw', -2, 3);
    add('sender', 'third', 'loss', -3, 4);
    const before = duelRecord(ctx, 'sender');
    adminReset(ctx, 'recipient');
    adminReset(ctx, 'recipient');
    expect(duelRecord(ctx, 'recipient').recent).toEqual([]);
    expect(duelRecord(ctx, 'sender')).toEqual({ ...before, recent: before.recent.map(row =>
      row.opponentId === 'recipient' ? { ...row, opponentId: null, opponentName: 'Former player' } : row) });
    expect(ctx.db.select().from(schema.duels).all()).toHaveLength(1);
    adminReset(ctx, 'sender');
    expect(ctx.db.select().from(schema.personalDuelResults).all().map(row => row.userId)).toEqual(['third']);
  });

  it('keeps the same result at the recent limit when timestamps tie across tables', () => {
    const ctx = parks();
    for (const [defenderId, eloDelta] of [['recipient', 16], ['third', 8]] as const) {
      ctx.db.insert(schema.duels).values({ challengerId: 'sender', defenderId,
        mode: 'ghost', result: 'win', eloDelta, createdAt: 1 }).run();
    }
    const before = duelRecord(ctx, 'sender', 1);
    expect(before.recent[0].eloDelta).toBe(16);
    adminReset(ctx, 'recipient');
    expect(duelRecord(ctx, 'sender', 1)).toEqual({ ...before,
      recent: [{ ...before.recent[0], opponentId: null, opponentName: 'Former player' }] });
  });

  it('rolls the entire reset back if personal history cannot be saved', () => {
    const ctx = parks();
    const saved = () => ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'recipient')).get();
    const before = saved();
    const deal = createTrade(ctx, 'sender', 'recipient', gift, empty);
    ctx.db.insert(schema.duels).values({ challengerId: 'recipient', defenderId: 'sender',
      mode: 'ghost', result: 'win', eloDelta: 16, createdAt: 1 }).run();
    ctx.db.$client.exec(`CREATE TRIGGER fail_history BEFORE INSERT ON personal_duel_results
      BEGIN SELECT RAISE(ABORT, 'history unavailable'); END`);
    expect(() => adminReset(ctx, 'recipient')).toThrow();
    expect(ctx.db.select().from(schema.trades).all()).toEqual([deal]);
    expect(ctx.db.select().from(schema.duels).all()).toHaveLength(1);
    expect(ctx.db.select().from(schema.personalOfferUsage).all()).toEqual([]);
    expect(ctx.db.select().from(schema.txLog).all()).toEqual([]);
    expect(saved()).toEqual(before);
    expect(liveRating(ctx, 'recipient')).toBe(TRADE_MIN_RATING);
  });
});
