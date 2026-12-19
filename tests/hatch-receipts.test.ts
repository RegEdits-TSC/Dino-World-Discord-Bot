import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { DAY_MS } from '../src/core/clock.js';
import { latestHatchId, pruneHatchReceipts } from '../src/core/hatch-receipts.js';
import { makeCtx } from './harness.js';
import { schema } from '../src/core/db/index.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { adminGive, adminReset, adminFastForward } from '../src/modules/admin/service.js';
import { createTrade, acceptTrade } from '../src/modules/trading/service.js';
import { TRADE_MIN_RATING } from '../src/data/trade.js';
import { hatchEgg, incubateEgg } from '../src/modules/hatchery/service.js';
import { beginDeletion, resolveDeletion } from '../src/modules/account/service.js';

function tradedPair() {
  const ctx = makeCtx({ nowMs: 1000 });
  for (const id of ['sender', 'recipient']) getOrCreateUser(ctx, id, 'Private name');
  for (let i = 0; i < 2; i++) adminGive(ctx, 'sender', { eggRarity: 'common' });
  ctx.db.update(schema.users).set({ parkRating: TRADE_MIN_RATING }).run();
  const empty = { cash: 0, foods: {}, eggIds: [], dinoIds: [] };
  const ids = ctx.db.select().from(schema.eggs).orderBy(schema.eggs.id).all().map(e => e.id);
  const deal = createTrade(ctx, 'sender', 'recipient', { ...empty, eggIds: ids }, empty);
  acceptTrade(ctx, 'recipient', deal.id);
  ctx.db.insert(schema.lots).values({ userId: 'recipient', kind: 'hatchery_lab', name: 'Lab', type: 'facility', level: 2 }).run();
  const due = ids.map(id => incubateEgg(ctx, 'recipient', id, null).hatchesAt!);
  ctx.setNow(Math.max(...due));
  return { ctx, ids };
}

type Fixture = ReturnType<typeof makeCtx>;
const receipts = (ctx: Fixture) => ctx.db.select().from(schema.hatchReceipts).orderBy(schema.hatchReceipts.id).all();

describe('private hatch evidence', () => {
  it.each([false, true])('links eggs to actual outcomes for simultaneous hatches (reverse order %s)', reverse => {
    const { ctx, ids } = tradedPair();
    if (reverse) ids.reverse();
    const results = ids.map(id => hatchEgg(ctx, 'recipient', id));
    expect(ctx.db.select().from(schema.eggs).all()).toEqual([]);
    expect(receipts(ctx)).toEqual(results.map((r, n) => ({
      id: n + 1, eggId: ids[n], dinoId: r.dinoId, userId: 'recipient', speciesId: r.species.id,
      source: 'admin', viaTrade: true, hatchedAt: ctx.now(),
    })));
    expect(() => hatchEgg(ctx, 'recipient', ids[0])).toThrow(/own/);
    expect(receipts(ctx)).toHaveLength(2);
    expect(ctx.notifications).toHaveLength(0);
  });

  it('keeps both the egg and park progress unchanged on a failed receipt insert', () => {
    const { ctx, ids } = tradedPair();
    const before = () => [schema.eggs, schema.dinos, schema.users, schema.speciesSeen,
      schema.seasonProgress, schema.userStats, schema.lots, schema.txLog].map(t => ctx.db.select().from(t).all());
    const initial = before();
    ctx.db.$client.exec("CREATE TRIGGER offline BEFORE INSERT ON hatch_receipts BEGIN SELECT RAISE(ABORT,'offline'); END");
    expect(() => hatchEgg(ctx, 'recipient', ids[0])).toThrow();
    expect(before()).toEqual(initial);
    expect(receipts(ctx)).toHaveLength(0);
    ctx.db.$client.exec('DROP TRIGGER offline');
    hatchEgg(ctx, 'recipient', ids[0]);
    expect(receipts(ctx)).toHaveLength(1);
  });

  it.each(['reset', 'delete'])('only clears the hatching park on %s', action => {
    const { ctx, ids } = tradedPair();
    hatchEgg(ctx, 'recipient', ids[0]);
    const original = receipts(ctx);
    adminFastForward(ctx, 'recipient', 720);
    adminReset(ctx, 'sender');
    expect(receipts(ctx)).toEqual(original);
    if (action === 'reset') adminReset(ctx, 'recipient');
    else expect(resolveDeletion(ctx, 'recipient', beginDeletion(ctx, 'recipient')!, true)).toBe('deleted');
    expect(receipts(ctx)).toEqual([]);
  });

  it('excludes and purges the exact 30-day boundary even when the hatchery is paused', () => {
    const { ctx, ids } = tradedPair();
    hatchEgg(ctx, 'recipient', ids[0]);
    const at = ctx.now();
    ctx.setNow(at + 1);
    hatchEgg(ctx, 'recipient', ids[1]);
    ctx.config.modules.hatchery = false;
    ctx.setNow(at + 30 * DAY_MS - 1);
    pruneHatchReceipts(ctx);
    expect(receipts(ctx)).toHaveLength(2);
    expect(latestHatchId(ctx, 'sender')).toBeUndefined();
    ctx.setNow(at + 30 * DAY_MS);
    pruneHatchReceipts(ctx);
    expect(receipts(ctx)).toMatchObject([{ eggId: ids[1] }]);
    expect(latestHatchId(ctx, 'recipient')).toBe(receipts(ctx)[0].id);
    ctx.setNow(ctx.now() + 1);
    expect(latestHatchId(ctx, 'recipient')).toBeUndefined();
    pruneHatchReceipts(ctx);
    expect(receipts(ctx)).toEqual([]);
    expect(ctx.db.select().from(schema.dinos).all()).toHaveLength(2);
  });

  it('keeps the egg source separate from inherited trade status and excludes private details', () => {
    const ctx = makeCtx({ nowMs: 1_000 });
    getOrCreateUser(ctx, 'hatcher', 'Private name');
    const egg = ctx.db.insert(schema.eggs).values({
      userId: 'hatcher', source: 'breeding', speciesId: 'triceratops', viaTrade: true,
      rarity: 'common', obtainedAt: 1, incubationStartedAt: 2, hatchesAt: 10,
    }).returning().get();
    const result = hatchEgg(ctx, 'hatcher', egg.id);
    expect(receipts(ctx)).toEqual([{ id: 1, eggId: egg.id, dinoId: result.dinoId, userId: 'hatcher',
      speciesId: 'triceratops', source: 'breeding', viaTrade: true, hatchedAt: 1_000 }]);
  });

  it('keeps evidence with the hatcher when a dinosaur changes hands', () => {
    const { ctx, ids } = tradedPair();
    const dino = hatchEgg(ctx, 'recipient', ids[1]);
    ctx.db.update(schema.users).set({ parkRating: TRADE_MIN_RATING }).run();
    const empty = { cash: 0, foods: {}, eggIds: [], dinoIds: [] };
    const deal = createTrade(ctx, 'recipient', 'sender', { ...empty, dinoIds: [dino.dinoId] }, empty);
    acceptTrade(ctx, 'sender', deal.id);
    expect(ctx.db.select().from(schema.dinos).where(eq(schema.dinos.id, dino.dinoId)).get()?.userId).toBe('sender');
    expect(receipts(ctx)).toMatchObject([{ userId: 'recipient', eggId: ids[1], dinoId: dino.dinoId }]);
    adminReset(ctx, 'sender');
    expect(receipts(ctx)).toHaveLength(1);
  });
});
