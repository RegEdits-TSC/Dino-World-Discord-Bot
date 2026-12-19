import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { makeCtx } from './harness.js';
import { currentHunger, DAY_MS } from '../src/core/clock.js';
import { schema } from '../src/core/db/index.js';
import { readStat } from '../src/core/stats.js';
import { assignDino, listDinos, unassignDino } from '../src/modules/park/dinos.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { pendingIncome } from '../src/modules/park/income.js';
import { feedAll, feedDino, previewStoredMeals } from '../src/modules/care/service.js';
import { dinoLabel } from '../src/core/autocomplete.js';
import { getSpecies } from '../src/data/species/index.js';
import { TRAITS } from '../src/data/traits.js';
import { spliceDino } from '../src/modules/genelab/service.js';
import { adminFastForward } from '../src/modules/admin/service.js';

const H = 3_600_000;
function setup(hunger: number, traits: string[] = []) {
  const ctx = makeCtx({ nowMs: 0 });
  getOrCreateUser(ctx, 'u', 'Park');
  const lot = ctx.db.insert(schema.lots).values({ userId: 'u', type: 'paddock',
    kind: 'herbivore_paddock', name: 'Paddock' }).returning().get();
  const { id } = ctx.db.insert(schema.dinos).values({ userId: 'u', speciesId: 'triceratops',
    hunger, traits, lastFedAt: 0, hatchedAt: 0, lotId: lot.id }).returning().get();
  const row = () => ctx.db.select().from(schema.dinos).where(eq(schema.dinos.id, id)).get()!;
  return { ctx, id, lot, row };
}

describe('stored dinosaur clocks', () => {
  it.each([2, 7, 30])('preserves hunger and remaining escape grace over %i days in storage', days => {
    const { ctx, id, lot, row } = setup(100);
    const before = 35 * H + 123;
    ctx.setNow(before);
    const hunger = currentHunger(row(), before);
    const escape = listDinos(ctx, 'u')[0].escapeAt!;
    unassignDino(ctx, 'u', id);
    const cash = pendingIncome(ctx, 'u');
    const after = before + days * DAY_MS;
    ctx.setNow(after);
    unassignDino(ctx, 'u', id); // retry an already completed move
    expect(currentHunger(row(), after)).toBe(hunger);
    expect(listDinos(ctx, 'u')[0].escapeAt).toBeNull();
    expect(pendingIncome(ctx, 'u')).toBe(cash);
    for (let i = 0; i < 5; i++) {
      assignDino(ctx, 'u', id, lot.id);
      expect(currentHunger(row(), after)).toBe(hunger);
      expect(listDinos(ctx, 'u')[0].escapeAt! - after).toBe(escape - before);
      unassignDino(ctx, 'u', id);
    }
    assignDino(ctx, 'u', id, lot.id);
    ctx.setNow(after + H);
    assignDino(ctx, 'u', id, lot.id);
    expect(currentHunger(row(), ctx.now())).toBeCloseTo(hunger - 100 / 48);
    expect(readStat(ctx, 'u', 'dinos_fed')).toBe(0);
  });

  it('pauses premium overfill and trait-adjusted drain across administrative clock advances', () => {
    const { ctx, id, lot, row } = setup(150, ['hardy']);
    ctx.setNow(8 * H);
    unassignDino(ctx, 'u', id);
    const hunger = currentHunger(row(), ctx.now());
    expect(hunger).toBeGreaterThan(100);
    adminFastForward(ctx, 'u', 48);
    expect(currentHunger(row(), ctx.now())).toBe(hunger);
    expect(feedAll(ctx, 'u').fed).toEqual([]);
    assignDino(ctx, 'u', id, lot.id);
    expect(currentHunger(row(), ctx.now())).toBe(hunger);
  });

  it('applies a faster drain only after the splice and keeps earned income', () => {
    const { ctx, id, row } = setup(100, ['hardy']);
    ctx.setNow(45 * H);
    ctx.economy.apply('u', { shards: 100 }, 'seed', ctx.now());
    expect(currentHunger(row(), ctx.now())).toBe(29.6875);
    expect(pendingIncome(ctx, 'u')).toBe(337);
    expect(spliceDino({ ...ctx, rng: () => 0 }, 'u', id, 0).after).toEqual(['prolific']);
    expect(currentHunger(row(), ctx.now())).toBe(29.6875);
    expect(pendingIncome(ctx, 'u')).toBe(337);
    expect(ctx.db.select().from(schema.users).get()?.shards).toBe(85);
    ctx.setNow(46 * H);
    expect(currentHunger(row(), ctx.now())).toBeCloseTo(29.6875 - 100 / 48);
    expect(listDinos(ctx, 'u')[0].escapeAt).toBeGreaterThan(ctx.now());
  });

  it('keeps one hour of grace through a slower housed splice, storage and reassignment', () => {
    const { ctx, id, lot, row } = setup(100);
    ctx.setNow(39 * H);
    ctx.economy.apply('u', { shards: 100 }, 'seed', ctx.now());
    const roll = (Object.keys(TRAITS).indexOf('hardy') + 0.5) / Object.keys(TRAITS).length;
    expect(spliceDino({ ...ctx, rng: () => roll }, 'u', id, 0).after).toEqual(['hardy']);
    expect(currentHunger(row(), ctx.now())).toBe(18.75);
    expect(listDinos(ctx, 'u')[0].escapeAt).toBeCloseTo(40 * H);
    ctx.setNow(ctx.now() + H / 2);
    unassignDino(ctx, 'u', id);
    ctx.setNow(ctx.now() + 7 * DAY_MS);
    assignDino(ctx, 'u', id, lot.id);
    expect(currentHunger(row(), ctx.now())).toBeCloseTo(18.75 - 50 / 64);
    expect(listDinos(ctx, 'u')[0].escapeAt! - ctx.now()).toBeCloseTo(H / 2);
    feedDino(ctx, 'u', id);
    expect(row().hungerHistory).toEqual([]);
  });

  it('limits same-time rerolls to one elapsed interval and protects overfill', () => {
    const { ctx, id, row } = setup(150, ['hardy']);
    ctx.setNow(8 * H);
    ctx.economy.apply('u', { shards: 100 }, 'seed', ctx.now());
    const hard = (Object.keys(TRAITS).indexOf('hardy') + 0.5) / Object.keys(TRAITS).length;
    for (const roll of [0, hard, 0]) spliceDino({ ...ctx, rng: () => roll }, 'u', id, 0);
    expect(currentHunger(row(), ctx.now())).toBe(137.5);
    expect(row().hungerHistory).toHaveLength(1);
    ctx.setNow(9 * H);
    expect(currentHunger(row(), ctx.now())).toBeCloseTo(137.5 - 100 / 48);
  });

  it('keeps the same stored hunger through a splice that changes its drain rate', () => {
    const { ctx, id, lot, row } = setup(100, ['hardy']);
    ctx.setNow(24 * H + 123);
    unassignDino(ctx, 'u', id);
    const hunger = currentHunger(row(), ctx.now());
    ctx.economy.apply('u', { shards: 100 }, 'seed', ctx.now());
    const result = spliceDino({ ...ctx, rng: () => 0 }, 'u', id, 0);
    expect(result.after).toEqual(['prolific']);
    expect(currentHunger(row(), ctx.now())).toBeCloseTo(hunger, 10);
    ctx.setNow(30 * DAY_MS);
    assignDino(ctx, 'u', id, lot.id);
    expect(currentHunger(row(), ctx.now())).toBeCloseTo(hunger, 10);
    expect(currentHunger(row(), ctx.now() + H)).toBeCloseTo(hunger - 100 / 48);
  });

  it.each([false, true])('keeps one hour of grace through a stored splice (off-diet destination: %s)', offDiet => {
    const { ctx, id, lot, row } = setup(100);
    ctx.setNow(39 * H);
    const d = listDinos(ctx, 'u')[0];
    expect(d.escapeAt! - ctx.now()).toBeCloseTo(H);
    unassignDino(ctx, 'u', id);
    const roll = (Object.keys(TRAITS).indexOf('hardy') + 0.5) / Object.keys(TRAITS).length;
    ctx.economy.apply('u', { shards: 100 }, 'seed', ctx.now());
    expect(spliceDino({ ...ctx, rng: () => roll }, 'u', id, 0).after).toEqual(['hardy']);
    ctx.setNow(30 * DAY_MS);
    const target = offDiet ? ctx.db.insert(schema.lots).values({ userId: 'u', type: 'paddock',
      kind: 'carnivore_paddock', name: 'Other' }).returning().get() : lot;
    assignDino(ctx, 'u', id, target.id, { allowMismatch: offDiet });
    expect(currentHunger(row(), ctx.now())).toBe(18.75);
    expect(dinoLabel(row(), getSpecies('triceratops'), ctx.now())).toContain('VERY HUNGRY');
    expect(listDinos(ctx, 'u')[0].escapeAt! - ctx.now()).toBeCloseTo(H);
    ctx.setNow(ctx.now() + H / 2);
    expect(currentHunger(row(), ctx.now())).toBeCloseTo(18.75 - 50 / 64);
    unassignDino(ctx, 'u', id);
    ctx.setNow(ctx.now() + DAY_MS);
    assignDino(ctx, 'u', id, lot.id);
    expect(listDinos(ctx, 'u')[0].escapeAt! - ctx.now()).toBeCloseTo(H / 2);
    feedDino(ctx, 'u', id);
    expect(row().hungerHistory).toEqual([]);
  });

  it('pauses already used grace through a temporarily comfortable habitat', () => {
    const { ctx, id, lot } = setup(100);
    const other = ctx.db.insert(schema.lots).values({ userId: 'u', type: 'paddock',
      kind: 'carnivore_paddock', name: 'Other' }).returning().get();
    assignDino(ctx, 'u', id, other.id, { allowMismatch: true });
    ctx.setNow(30 * H);
    expect(listDinos(ctx, 'u')[0].escapeAt).toBeCloseTo(32 * H);
    assignDino(ctx, 'u', id, lot.id);
    expect(listDinos(ctx, 'u')[0].escapeAt).toBeCloseTo(34 * H);
    assignDino(ctx, 'u', id, other.id, { allowMismatch: true });
    expect(listDinos(ctx, 'u')[0].escapeAt).toBeCloseTo(32 * H);
  });

  it('keeps depleted legacy hunger but starts the full grace period on first placement', () => {
    const { ctx, id, row, lot } = setup(100);
    ctx.db.update(schema.dinos).set({ lotId: null, storedHungerAgeMs: 7 * DAY_MS }).run();
    ctx.setNow(9 * DAY_MS);
    assignDino(ctx, 'u', id, lot.id);
    expect(currentHunger(row(), ctx.now())).toBe(0);
    expect(listDinos(ctx, 'u')[0].escapeAt! - ctx.now()).toBe(8 * H);
  });

  it('preserves an escape that fell due before unassignment', () => {
    const { ctx, id, row } = setup(100);
    const deadline = listDinos(ctx, 'u')[0].escapeAt!;
    ctx.setNow(deadline + 1);
    unassignDino(ctx, 'u', id);
    expect(row()).toMatchObject({ lotId: null, escapedAt: deadline });
    expect(() => feedDino(ctx, 'u', id)).toThrow('escaped');
  });

  it('feeding a hungry stored dino spends food once through feed-all and freezes the new level', () => {
    const { ctx, id, row } = setup(55);
    unassignDino(ctx, 'u', id);
    const food = () => ctx.economy.getFoodInventory('u').ferns!;
    const before = food();
    expect(feedAll(ctx, 'u').fed).toEqual([]);
    const quote = previewStoredMeals(ctx, 'u');
    expect(quote.extra).toEqual({ ferns: 5 });
    expect(feedAll(ctx, 'u', quote.key).fed).toEqual([id]);
    expect(() => feedAll(ctx, 'u', quote.key)).toThrow('meal plan has changed');
    ctx.setNow(30 * DAY_MS);
    expect(feedAll(ctx, 'u').fed).toEqual([]);
    expect(currentHunger(row(), ctx.now())).toBe(100);
    expect(food()).toBe(before - 5);
    expect(() => feedDino(ctx, 'u', id)).toThrow('No Ferns spent');
    expect(food()).toBe(before - 5);
    expect(readStat(ctx, 'u', 'dinos_fed')).toBe(1);
  });
});
