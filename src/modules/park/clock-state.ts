import { and, eq } from 'drizzle-orm';
import * as schema from '../../core/db/schema.js';
import type { Ctx } from '../../core/context.js';
import { elapsedGrace, hungerAgeMs, type ClockDino, type HabitatClock } from '../../core/clock.js';
import { getSpecies } from '../../data/species/index.js';
import { FACILITIES } from '../../data/facilities.js';
import { PADDOCKS } from '../../data/paddocks.js';

export type User = typeof schema.users.$inferSelect;
export type Lot = typeof schema.lots.$inferSelect;

// Best row per kind. buildLot now blocks new duplicates, but rows that predate that block
// still exist on live databases, and `find` resolved them to whichever the unordered SELECT
// returned first — usually the lowest id, i.e. the one the player did NOT upgrade.
// Returns 0 when the kind is absent; callers branch on that rather than indexing with a
// computed maximum, because Math.max() of an empty list is -Infinity and neither level
// table guards its index.
export function facilityLevel(lots: ReadonlyArray<Pick<Lot, 'kind' | 'level'>>, kind: string): number {
  return lots.reduce((best, l) => (l.kind === kind && l.level > best ? l.level : best), 0);
}

/**
 * Read a per-level facility array safely. `level` is 1-based; 0 means "absent" and takes
 * the fallback. A level ABOVE the array clamps to its top entry rather than reading
 * undefined — the safe direction, because `undefined` does not throw here, it silently
 * disables the thing being read: `count >= undefined` is false (no incubation cap at all),
 * and `from + undefined` is NaN (no income, and a literal "Collect NaN" button). Neither
 * npm test nor npm run typecheck can see that class of bug; tsconfig has strict but not
 * noUncheckedIndexedAccess.
 */
export function levelValue(table: number[] | undefined, level: number, fallback: number): number {
  if (level <= 0 || !table || table.length === 0) return fallback;
  return table[Math.min(level, table.length) - 1] ?? fallback;
}

// Routed through levelValue like capHours/incubatorSlots/breedingSlots, so every per-level
// facility array in the codebase resolves the same way. It kept its own inline `?? 0` for a
// while, which was safe (a bonus of 0 cannot make NaN) but differed in its out-of-range
// semantics: a level above the array silently zeroed the whole facility's contribution.
// levelValue clamps to the top entry instead — chosen deliberately, because a level past the
// array's end means the array is stale, and paying the top bonus is the direction that does
// not quietly cut income for a player who legitimately upgraded.
export function facilityBonusPct(lots: Lot[]): number {
  return Object.keys(FACILITIES).reduce(
    (sum, kind) => sum + levelValue(FACILITIES[kind].incomeBonusPct, facilityLevel(lots, kind), 0), 0);
}

export function capHours(lots: Lot[]): number {
  return levelValue(FACILITIES.visitor_center.capHours, facilityLevel(lots, 'visitor_center'), 8);
}

type ClockResident = Pick<typeof schema.dinos.$inferSelect,
  'speciesId' | 'hunger' | 'lastFedAt' | 'escapedAt' | 'traits' | 'hungerHistory' | 'habitatClock'>;

export function clockDino(d: ClockResident, lot?: Pick<Lot, 'type' | 'kind' | 'decor'> | null): ClockDino {
  const paddock = lot?.type === 'paddock' ? lot : null;
  return {
    species: getSpecies(d.speciesId),
    paddock: paddock ? PADDOCKS[paddock.kind] : null,
    decor: paddock?.decor ?? [],
    hungerAtFed: d.hunger, lastFedAt: d.lastFedAt, escapedAt: d.escapedAt,
    traits: d.traits, hungerHistory: d.hungerHistory, habitatClock: d.habitatClock,
  };
}

export function habitatChange(ctx: Ctx, d: typeof schema.dinos.$inferSelect, now: number, previousLot?: Lot): HabitatClock {
  const sinceAgeMs = hungerAgeMs(d, now);
  if (d.lotId === null) return d.habitatClock ?? { sinceAgeMs, graceUsedMs: 0 };
  const lot = previousLot ?? ctx.db.select().from(schema.lots)
    .where(and(eq(schema.lots.id, d.lotId), eq(schema.lots.userId, d.userId))).get();
  return { sinceAgeMs, graceUsedMs: elapsedGrace(clockDino(d, lot), now) };
}

export function toClockDinos(ctx: Pick<Ctx, 'db'>, userId: string): { clockDinos: ClockDino[]; lots: Lot[]; user: User; dinos: Array<typeof schema.dinos.$inferSelect> } {
  const user = ctx.db.select().from(schema.users)
    .where(eq(schema.users.discordId, userId)).get()!;
  const lots = ctx.db.select().from(schema.lots)
    .where(eq(schema.lots.userId, userId)).all();
  const lotById = new Map(lots.map((l) => [l.id, l]));
  const dinos = ctx.db.select().from(schema.dinos)
    .where(eq(schema.dinos.userId, userId)).all();
  const clockDinos = dinos.map(d => clockDino(d, d.lotId === null ? null : lotById.get(d.lotId)));
  return { clockDinos, lots, user, dinos };
}
