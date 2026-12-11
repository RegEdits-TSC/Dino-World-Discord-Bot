import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { makeCtx } from './harness.js';
import { schema } from '../src/core/db/index.js';
import { assignDino, unassignDino } from '../src/modules/park/dinos.js';
import { collectIncome, pendingIncome } from '../src/modules/park/income.js';
import { incomeCapAlertFor } from '../src/modules/park/alert-detect.js';
import { toClockDinos, upgradeLot } from '../src/modules/park/service.js';
import { sellDino } from '../src/modules/shop/shards.js';

const HOUR = 3_600_000;
const player = 'fixture';
function park(housed = true) {
  const ctx = makeCtx();
  ctx.db.insert(schema.users).values({ discordId: player, cash: 100_000, lastCollectAt: 0, createdAt: 0 }).run();
  const lot = ctx.db.insert(schema.lots).values({ userId: player, name: 'Meadow', type: 'paddock', kind: 'herbivore_paddock' }).returning().get();
  const dino = ctx.db.insert(schema.dinos).values({
    userId: player, speciesId: 'triceratops', lotId: housed ? lot.id : null, hunger: 100, lastFedAt: 0, hatchedAt: 0,
  }).returning().get();
  const user = () => ctx.db.select().from(schema.users).where(eq(schema.users.discordId, player)).get()!;
  return { ctx, user, lot, dino };
}

describe('earned park cash', () => {
  it('keeps the capped $330 after unassign and pays it just once on Collect', () => {
    const { ctx, user, dino } = park();
    ctx.setNow(8 * HOUR);
    expect(pendingIncome(ctx, player)).toBe(330);
    unassignDino(ctx, player, dino.id);
    expect(user()).toMatchObject({ pendingParkCash: 330, cash: 100_000, lastCollectAt: 0 });
    expect(incomeCapAlertFor(toClockDinos(ctx, player), ctx.now())?.pending).toBe(330);
    expect(ctx.db.select().from(schema.userStats).all()).toEqual([]);
    expect(collectIncome(ctx, player).amount).toBe(330);
    expect(collectIncome(ctx, player).amount).toBe(0);
    expect(user().cash).toBe(100_330);
  });

  it('a first assignment after the cap restarts earning and carries fractional cash', () => {
    const { ctx, user, lot, dino } = park(false);
    ctx.db.update(schema.users).set({ pendingParkCash: 0.75 }).run();
    ctx.setNow(9 * HOUR);
    assignDino(ctx, player, dino.id, lot.id);
    expect(user()).toMatchObject({ incomeWindowStart: ctx.now(), lastCollectAt: 0, pendingParkCash: 0.75 });
    expect(pendingIncome(ctx, player)).toBe(0);
    expect(ctx.db.select().from(schema.txLog).all()).toEqual([]);
    expect(ctx.db.select().from(schema.userStats).all()).toEqual([]);
    ctx.setNow(10 * HOUR);
    expect(collectIncome(ctx, player).amount).toBeGreaterThan(0);
    expect(user().incomeWindowStart).toBeNull();
  });

  it('does not reopen a capped window with collectible cash, even after rehousing', () => {
    const { ctx, user, lot, dino } = park();
    ctx.setNow(9 * HOUR);
    unassignDino(ctx, player, dino.id);
    assignDino(ctx, player, dino.id, lot.id);
    ctx.setNow(10 * HOUR);
    expect(user().incomeWindowStart).toBeNull();
    expect(collectIncome(ctx, player).amount).toBe(330);
  });

  it('upgrading the Visitor Center after its old cap pays only future eligible time', () => {
    const { ctx } = park();
    const center = ctx.db.insert(schema.lots).values({ userId: player, name: 'Visitors', kind: 'visitor_center', type: 'facility' }).returning().get();
    ctx.setNow(10 * HOUR);
    const before = pendingIncome(ctx, player);
    upgradeLot(ctx, player, center.id, 1);
    expect(pendingIncome(ctx, player)).toBe(before);
    ctx.setNow(12 * HOUR);
    const after = pendingIncome(ctx, player);
    expect(after).toBeGreaterThan(before);
    ctx.setNow(14 * HOUR);
    expect(pendingIncome(ctx, player)).toBe(after);
  });

  it('selling the last housed dinosaur preserves its income separately from the sale', () => {
    const { ctx, dino, user } = park();
    ctx.setNow(8 * HOUR);
    const { cash } = sellDino(ctx, player, dino.id);
    expect(user().cash).toBe(100_000 + cash);
    expect(collectIncome(ctx, player).amount).toBe(330);
  });

  it('rolls back the bank, housing and stats when an unassignment or collection fails', () => {
    const { ctx, user, dino } = park();
    ctx.setNow(8 * HOUR);
    const before = user();
    ctx.db.$client.exec("CREATE TRIGGER fail_move BEFORE UPDATE OF lot_id ON dinos BEGIN SELECT RAISE(ABORT,'move failure'); END");
    expect(() => unassignDino(ctx, player, dino.id)).toThrow('move failure');
    expect(user()).toEqual(before);
    ctx.db.$client.exec("CREATE TRIGGER fail_collect BEFORE INSERT ON user_stats BEGIN SELECT RAISE(ABORT,'stat failure'); END");
    expect(() => collectIncome(ctx, player)).toThrow('stat failure');
    expect(user()).toEqual(before);
    expect(ctx.db.select().from(schema.txLog).all()).toEqual([]);
    expect(pendingIncome(ctx, player)).toBe(330);
  });

  it.each([1, 8, 48, 240])('preserves total income across %i collections', count => {
    const { ctx, user } = park();
    for (let n = 1; n <= count; n++) {
      ctx.setNow(n * 8 * HOUR / count);
      collectIncome(ctx, player);
    }
    expect(user().cash).toBe(100_330);
    expect(user().pendingParkCash).toBeCloseTo(0, 8);
  });
});
