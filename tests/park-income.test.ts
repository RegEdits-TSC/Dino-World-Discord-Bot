import { seedTradeParks } from './trade-park.js';
import { setAvailability } from '../src/modules/trading/listings.js';
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { makeCtx } from './harness.js';
import { schema } from '../src/core/db/index.js';
import { assignDino, unassignDino } from '../src/modules/park/dinos.js';
import { collectIncome, pendingIncome } from '../src/modules/park/income.js';
import { incomeCapAlertFor } from '../src/modules/park/alert-detect.js';
import { toClockDinos, upgradeLot } from '../src/modules/park/service.js';
import { createTrade, acceptTrade } from '../src/modules/trading/service.js';
import { settleEscapes } from '../src/modules/park/escapes.js';
import { rescueDino } from '../src/modules/care/service.js';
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
  it('uses the collection instant for both progress counters when the clock crosses a season boundary', () => {
    const { ctx } = park();
    const boundary = 30 * 24 * HOUR;
    ctx.setNow(boundary - 1);
    const timestamps: number[] = [];
    ctx.preparePlayerProgress = operation => {
      timestamps.push(operation.now());
      ctx.setNow(boundary);
    };
    expect(collectIncome(ctx, player).amount).toBeGreaterThan(0);
    expect(timestamps).toEqual([boundary - 1, boundary - 1]);
  });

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

  it('starts a full window when a cap upgrade makes a productive sub-dollar park eligible again', () => {
    const { ctx, lot, dino, user } = park(false);
    const center = ctx.db.insert(schema.lots).values({ userId: player, type: 'facility', kind: 'visitor_center', name: 'Visitors' }).returning().get();
    ctx.setNow(8 * HOUR - 1000);
    assignDino(ctx, player, dino.id, lot.id);
    ctx.setNow(10 * HOUR);
    upgradeLot(ctx, player, center.id, 1);
    expect(user().incomeWindowStart).toBe(10 * HOUR);
    expect(user().pendingParkCash).toBeGreaterThan(0);
    expect(pendingIncome(ctx, player)).toBe(0);
    ctx.setNow(21 * HOUR);
    const before = pendingIncome(ctx, player);
    ctx.setNow(22 * HOUR);
    expect(pendingIncome(ctx, player)).toBeGreaterThan(before);
  });

  it('uses the latest settlement for the next cap if the clock moves backward', () => {
    const { ctx, lot, dino, user } = park();
    ctx.setNow(6 * HOUR);
    assignDino(ctx, player, dino.id, lot.id);
    ctx.setNow(5 * HOUR);
    expect(collectIncome(ctx, player).amount).toBeGreaterThan(0);
    expect(user()).toMatchObject({ lastCollectAt: 5 * HOUR, incomeWindowStart: 6 * HOUR, incomeSettledAt: 6 * HOUR });
    expect(collectIncome(ctx, player).amount).toBe(0);
    ctx.setNow(13 * HOUR);
    const before = pendingIncome(ctx, player);
    ctx.setNow(14 * HOUR);
    expect(pendingIncome(ctx, player)).toBeGreaterThan(before);
  });

  it.each([6, 10])('retains the full dormant restart window after a clock rollback to hour %i', hour => {
    const { ctx, lot, dino, user } = park(false);
    ctx.db.update(schema.users).set({ incomeSettledAt: 24 * HOUR, pendingParkCash: 0.75 }).run();
    ctx.setNow(hour * HOUR);
    assignDino(ctx, player, dino.id, lot.id);
    expect(user()).toMatchObject({ incomeWindowStart: 24 * HOUR, incomeSettledAt: 24 * HOUR, pendingParkCash: 0.75 });
    ctx.setNow(24 * HOUR);
    expect(pendingIncome(ctx, player)).toBe(0);
    ctx.setNow(31 * HOUR);
    const before = pendingIncome(ctx, player);
    ctx.setNow(32 * HOUR);
    const full = pendingIncome(ctx, player);
    expect(full).toBeGreaterThan(before);
    ctx.setNow(33 * HOUR);
    expect(pendingIncome(ctx, player)).toBe(full);
  });

  it('checks current ownership inside the income transaction and rolls back a stale move', () => {
    const { ctx, dino, user } = park();
    ctx.db.insert(schema.users).values({ discordId: 'other', createdAt: 0, lastCollectAt: 0 }).run();
    const before = user();
    ctx.db.$client.exec(`CREATE TRIGGER transfer_at_checkpoint AFTER UPDATE OF income_settled_at_ms ON users
      BEGIN UPDATE dinos SET user_id='other' WHERE id=${dino.id}; END`);
    ctx.setNow(2 * HOUR);
    expect(() => unassignDino(ctx, player, dino.id)).toThrow('You do not own');
    expect(user()).toEqual(before);
    expect(ctx.db.select().from(schema.dinos).get()).toMatchObject({ userId: player, lotId: dino.lotId });
  });

  it('keeps both parties’ earned cash when swapping housed dinosaurs', () => {
    const { ctx, dino } = park();
    const other = 'other';
    ctx.db.insert(schema.users).values({ discordId: other, createdAt: 0, lastCollectAt: 0 }).run();
    seedTradeParks(ctx);
    const enclosure = ctx.db.insert(schema.lots).values({ userId: other, type: 'paddock', kind: 'herbivore_paddock', name: 'Meadow' }).returning().get();
    const animal = ctx.db.insert(schema.dinos).values({ userId: other, lotId: enclosure.id, speciesId: 'triceratops', hunger: 80, lastFedAt: 0, hatchedAt: 0 }).returning().get();
    ctx.setNow(4 * HOUR);
    const amounts = [pendingIncome(ctx, player), pendingIncome(ctx, other)];
    expect(amounts[0]).toBeGreaterThan(amounts[1]);
    const side = (id: number) => ({ cash: 0, foods: {}, dinoIds: [id], eggIds: [] });
    setAvailability(ctx, other, `dino:${animal.id}`, 1);
    const trade = createTrade(ctx, player, other, side(dino.id), side(animal.id));
    acceptTrade(ctx, other, trade.id);
    expect(ctx.db.select().from(schema.dinos).all().filter(d => d.id === dino.id || d.id === animal.id)
      .map(d => d.lotId)).toEqual([null, null]);
    expect([collectIncome(ctx, player).amount, collectIncome(ctx, other).amount]).toEqual(amounts);
  });

  it('stamping a natural escape and rescuing preserve the cash already earned', () => {
    const { ctx, dino } = park();
    ctx.setNow(72 * HOUR);
    const before = pendingIncome(ctx, player);
    expect(settleEscapes(ctx, player)).toEqual([dino.id]);
    expect(pendingIncome(ctx, player)).toBe(before);
    rescueDino(ctx, player, dino.id);
    expect(collectIncome(ctx, player).amount).toBe(before);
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
