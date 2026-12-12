import { eq } from 'drizzle-orm';
import type { Ctx } from '../../core/context.js';
import { schema } from '../../core/db/index.js';
import { locksFor } from '../../core/locks.js';
import { getSpecies } from '../../data/species/index.js';
import type { Rarity } from '../../data/types.js';

export function saleBlockReason(rarity: Rarity, locked: boolean): string | undefined {
  if (locked) return 'That dino is locked (pending trade or breeding).';
  if (rarity === 'mythic') return 'Mythics cannot be sold.';
}

/** The player can keep any one owned copy, including an animal currently in escrow. */
export function hasSpareDinosaurs(ctx: Ctx, userId: string, target: number): boolean {
  const dinos = ctx.db.select({ id: schema.dinos.id, species: schema.dinos.speciesId }).from(schema.dinos)
    .where(eq(schema.dinos.userId, userId)).all();
  if (dinos.length <= target) return false;
  const locks = locksFor(ctx, userId).dinos;
  const counts = new Map<string, { owned: number; sellable: number }>();
  for (const d of dinos) {
    const count = counts.get(d.species) ?? { owned: 0, sellable: 0 };
    count.owned++;
    if (!saleBlockReason(getSpecies(d.species).rarity, locks.has(d.id))) count.sellable++;
    counts.set(d.species, count);
  }
  let spare = 0;
  for (const count of counts.values()) spare += Math.min(count.owned - 1, count.sellable);
  return spare >= target;
}
