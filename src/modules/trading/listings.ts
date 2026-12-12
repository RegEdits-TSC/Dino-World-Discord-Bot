import { and, eq, gt, inArray, sql } from 'drizzle-orm';
import type { Ctx } from '../../core/context.js';
import { schema } from '../../core/db/index.js';
import type { TradeSide } from '../../core/db/schema.js';
import { locksFor } from '../../core/locks.js';
import { FOODS, type FoodId } from '../../data/foods.js';
import { getSpecies } from '../../data/species/index.js';
import { TradeError } from './validate.js';

type View = 'give' | 'want' | 'manage';

export function animals(ctx: Ctx, owner: string, kind: 'dino' | 'egg', view: View,
  ids?: number[], locks = locksFor(ctx, owner)) {
  if (kind === 'dino') {
    const d = schema.dinos;
    return ctx.db.select().from(d).where(and(
      eq(d.userId, owner), view === 'want' ? eq(d.tradeListed, true) : undefined, ids && inArray(d.id, ids),
    )).all()
      .flatMap(row => {
        const species = getSpecies(row.speciesId);
        const eligible = !locks.dinos.has(row.id) && row.escapedAt === null && species.rarity !== 'mythic';
        if (!eligible && !(view === 'manage' && row.tradeListed)) return [];
        return [{ id: row.id, label: `🦖 ${species.name} (${species.rarity})`, listed: row.tradeListed, eligible }];
      });
  }
  const e = schema.eggs;
  return ctx.db.select().from(e).where(and(
      eq(e.userId, owner), view === 'want' ? eq(e.tradeListed, true) : undefined, ids && inArray(e.id, ids),
    )).all()
    .flatMap(row => {
      const eligible = !locks.eggs.has(row.id) && row.incubationStartedAt === null && row.rarity !== 'mythic';
      if (!eligible && !(view === 'manage' && row.tradeListed)) return [];
      return [{ id: row.id, label: `🥚 ${row.rarity} egg`, listed: row.tradeListed, eligible }];
    });
}

export function listedFood(ctx: Ctx, owner: string): Partial<Record<FoodId, number>> {
  const f = schema.foodInventory;
  const rows = ctx.db.select({ id: f.foodId, listed: f.listedQty }).from(f)
    .where(and(eq(f.userId, owner), gt(f.listedQty, 0))).all();
  return Object.fromEntries(rows.map(r => [r.id, r.listed]));
}

// Called within the same writer transaction as offer creation.
export function requireListings(ctx: Ctx, owner: string, side: TradeSide): void {
  const unavailable = () => new TradeError('A requested item or quantity is unavailable for trade.');
  const locks = side.dinoIds.length || side.eggIds.length ? locksFor(ctx, owner) : undefined;
  for (const [kind, ids] of [['dino', side.dinoIds], ['egg', side.eggIds]] as const) {
    if (!ids.length) continue;
    const available = new Set(animals(ctx, owner, kind, 'want', ids, locks).map(a => a.id));
    if (ids.some(id => !available.has(id))) throw unavailable();
  }
  if (Object.keys(side.foods).length) {
    const stock = listedFood(ctx, owner);
    for (const [id, qty] of Object.entries(side.foods)) {
      if ((stock[id as FoodId] ?? 0) < qty) throw unavailable();
    }
  }
}

export function setAvailability(ctx: Ctx, owner: string, item: string, amount: number): void {
  if (!Number.isSafeInteger(amount) || amount < 0) throw new TradeError('Enter a whole quantity of zero or more.');
  ctx.db.transaction(() => {
    const [kind, raw, extra] = item.split(':');
    if (!raw || extra !== undefined) throw new TradeError('Choose one of your items.');
    if (kind === 'food' && Object.hasOwn(FOODS, raw)) {
      const f = schema.foodInventory;
      const match = and(eq(f.userId, owner), eq(f.foodId, raw));
      const stock = ctx.db.select().from(f).where(match).get();
      if (amount > (stock?.qty ?? 0)) throw new TradeError('You cannot list more food than you hold.');
      ctx.db.update(f).set({ listedQty: amount }).where(match).run();
      return;
    }
    if ((kind !== 'dino' && kind !== 'egg') || !/^\d+$/.test(raw)) throw new TradeError('Choose one of your items.');
    if (amount > 1) throw new TradeError('Use 1 to list this item or 0 to withdraw it.');
    const id = Number(raw);
    const row = animals(ctx, owner, kind, 'manage', [id])[0];
    if (!row || (amount && !row.eligible)) throw new TradeError('Choose one of your eligible items.');
    const table = kind === 'dino' ? schema.dinos : schema.eggs;
    ctx.db.update(table).set({ tradeListed: amount === 1 }).where(and(eq(table.userId, owner), eq(table.id, id))).run();
  }, { behavior: 'immediate' });
}

// An accepted trade consumes the advertised units even when both parties give the same food.
export function consumeFoodListings(ctx: Ctx, owner: string, side: TradeSide): void {
  const f = schema.foodInventory;
  for (const [id, amount] of Object.entries(side.foods)) {
    ctx.db.update(f).set({ listedQty: sql`max(0, ${f.listedQty} - ${amount})` })
      .where(and(eq(f.userId, owner), eq(f.foodId, id), gt(f.listedQty, 0))).run();
  }
}
