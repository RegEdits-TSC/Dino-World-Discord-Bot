import { eq, inArray } from 'drizzle-orm';
import { schema } from '../../core/db/index.js';
import type { Ctx } from '../../core/context.js';
import { baseComfortAt, escapeMoment, type ClockDino } from '../../core/clock.js';
import { clockDino, toClockDinos, type Lot } from './clock-state.js';
import { allSpecies } from '../../data/species/index.js';
import { ratedDecorCount } from '../../data/decor.js';
import { attendanceOf } from './attendance.js';
import { RARITY_WEIGHT, RATING_WEIGHTS, PARK_TARGET, COLLECTION_TARGET, RATING_SCALE } from '../../data/progression.js';

// re-export the pure gating helpers so later modules can import from './rating.js'
export { siteUnlocked, lotSlots, shopCeiling, mythicUnlocked } from '../../data/progression.js';

// The board, trade gate and park views share the same read-only calculation.
// The best score belongs to progression and is updated only by normal park writes.
export function ratingAt(lots: ReadonlyArray<Pick<Lot, 'type' | 'level' | 'decor'>>, clockDinos: ClockDino[], now: number): number {
  const owned = new Map(clockDinos.map((d) => [d.species.id, d.species.rarity]));
  const ownedWeight = [...owned.values()].reduce((s, rarity) => s + RARITY_WEIGHT[rarity], 0);
  const collection = Math.min(1, ownedWeight / COLLECTION_TARGET);
  const parkRaw = lots.reduce((s, l) => s + l.level + (l.type === 'paddock' ? ratedDecorCount(l.decor) : 0), 0);
  const park = Math.min(1, parkRaw / PARK_TARGET);
  const assigned = clockDinos.filter((d) => d.paddock && escapeMoment(d, now) === null);
  // baseComfortAt, never comfortAt: enrichment must not move rating, because
  // ratingHighWater is monotone and gates lot slots, sites, the shop ceiling and the
  // mythic unlock. See src/core/clock.ts's comment at baseComfortAt.
  const comfort = assigned.length === 0 ? 0
    : assigned.reduce((s, d) => s + baseComfortAt(d, now), 0) / assigned.length;
  return Math.round(RATING_SCALE * (
    RATING_WEIGHTS.collection * collection + RATING_WEIGHTS.park * park + RATING_WEIGHTS.comfort * comfort));
}

// Two projections for any roster size. Resolve ownership before pairing a resident
// with its habitat. Stored or escaped species still count toward collection.
export function liveRatings(ctx: Ctx, userIds?: string[]): Map<string, number> {
  if (userIds?.length === 0) return new Map();
  const now = ctx.now();
  const { lots, dinos } = schema;
  const grounds = ctx.db.select({ id: lots.id, userId: lots.userId, type: lots.type, level: lots.level,
    kind: lots.kind, decor: lots.decor }).from(lots).where(userIds && inArray(lots.userId, userIds)).all();
  const byId = new Map(grounds.map(l => [l.id, l]));
  const parks = new Map<string, { lots: typeof grounds; residents: ClockDino[] }>();
  function park(id: string) {
    let p = parks.get(id);
    if (!p) { p = { lots: [], residents: [] }; parks.set(id, p); }
    return p;
  }
  for (const lot of grounds) park(lot.userId).lots.push(lot);
  const roster = new Set(allSpecies().map(s => s.id));
  const residents = ctx.db.select({ userId: dinos.userId, lotId: dinos.lotId, speciesId: dinos.speciesId,
    hunger: dinos.hunger, lastFedAt: dinos.lastFedAt, escapedAt: dinos.escapedAt, traits: dinos.traits,
    hungerHistory: dinos.hungerHistory, habitatClock: dinos.habitatClock,
  }).from(dinos).where(userIds && inArray(dinos.userId, userIds)).all();
  for (const d of residents) {
    if (!roster.has(d.speciesId)) continue;
    const lot = d.lotId === null ? undefined : byId.get(d.lotId);
    park(d.userId).residents.push(clockDino(d, lot?.userId === d.userId ? lot : null));
  }
  const scores = new Map<string, number>();
  for (const [id, p] of parks) scores.set(id, ratingAt(p.lots, p.residents, now));
  return scores;
}

export function liveRating(ctx: Ctx, userId: string): number {
  return liveRatings(ctx, [userId]).get(userId) ?? 0;
}

export function recomputeRating(ctx: Ctx, userId: string): { rating: number; highWater: number } {
  const { clockDinos, lots, user } = toClockDinos(ctx, userId);
  const rating = ratingAt(lots, clockDinos, ctx.now());
  const highWater = Math.max(user.ratingHighWater, rating);
  // Attendance rides the same recompute rather than 14 new call sites: its inputs are
  // dinos, lots and attractions, so every mutation that moves rating can move it too.
  // Attendance uses its own three read-only queries and the guest display's escape clock.
  const attendanceBest = Math.max(user.attendanceHighWater, attendanceOf(ctx, userId).attendance);
  ctx.db.update(schema.users)
    .set({ parkRating: rating, ratingHighWater: highWater, attendanceHighWater: attendanceBest })
    .where(eq(schema.users.discordId, userId)).run();
  return { rating, highWater };
}
