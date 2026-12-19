import { and, inArray, isNotNull, isNull } from 'drizzle-orm';
import { allSpecies } from '../../data/species/index.js';
import { schema } from '../../core/db/index.js';
import type { Ctx } from '../../core/context.js';
import { escapeMoment } from '../../core/clock.js';
import { clockDino, facilityLevel, levelValue } from './clock-state.js';
import { attractionFor } from '../../data/attractions.js';
import { attendanceFrom } from '../../data/attendance.js';

export interface Attendance {
  attendance: number; distinctSpecies: number; drawTotal: number; vcLevel: number;
}

/**
 * Guests per hour, derived at read time and stored never — the same philosophy as escrow
 * locks, quest progress and world events.
 *
 * PURE. It must never write, because it is read for OTHER players' parks (the leaderboard,
 * a visit, another player's park card). The monotone high-water is stamped separately, by
 * recomputeRating, which only ever runs in a write context — the legacyRank / bumpLegacyBest
 * split (./ranks.ts) applied again.
 *
 * The dino predicate is TIME-AWARE, via escapeMoment (../../core/clock.js): it resolves a
 * stored escapedAt when one is set and otherwise computes the escape instant, so a dino that
 * is live-escaped but never settled stops counting the moment it crosses. Reading the stored
 * column alone let attendanceHighWater — monotone, and the column claimMilestone pays out on
 * with no path back down — bank guests from dinos that were long gone, because neither
 * /guests build nor /build nor /upgrade calls settleEscapes and nothing else had settled
 * them. ratingHighWater was never exposed to this shape: baseComfortAt is time-aware, so a
 * starving dino already contributes near-zero comfort there.
 *
 * This is a FILTER and never a settling call. escapeMoment is a pure read — the same reason
 * duels' eligibleDinos (../duels/service.ts) uses it instead of settleEscapes when resolving
 * a DEFENDER's squad from a command they never ran.
 *
 * Nothing here reads hunger, comfort, the world event or the season: attendance is a GATE,
 * and a gate that moves with the clock or the calendar has no stable threshold. It also never
 * reads the cosmetic landmark prestige column on users — that would convert a deliberately
 * powerless ladder into a power ladder, and tests/landmarks.test.ts polices (by identifier,
 * so it is never named literally here) the closed file list allowed to mention it at all.
 */
export function attendanceOf(ctx: Ctx, userId: string): Attendance {
  return attendanceByPark(ctx, [userId]).get(userId)
    ?? { attendance: attendanceFrom(0, 0, 0), distinctSpecies: 0, drawTotal: 0, vcLevel: 0 };
}

// Read every requested park at one instant. An omitted list means global,
// while an empty membership list must not read any parks.
export function attendanceByPark(ctx: Ctx, userIds?: string[]): Map<string, Attendance> {
  if (userIds?.length === 0) return new Map();
  const now = ctx.now();
  const { dinos, lots, attractions } = schema;
  const dinoRows = ctx.db.select({
    userId: dinos.userId, speciesId: dinos.speciesId, lotId: dinos.lotId, escapedAt: dinos.escapedAt,
    hunger: dinos.hunger, lastFedAt: dinos.lastFedAt, traits: dinos.traits,
    hungerHistory: dinos.hungerHistory, habitatClock: dinos.habitatClock,
  }).from(dinos).where(and(isNotNull(dinos.lotId), isNull(dinos.escapedAt),
    userIds && inArray(dinos.userId, userIds))).all();
  const lotRows = ctx.db.select({
    id: lots.id, userId: lots.userId, type: lots.type, kind: lots.kind, level: lots.level, decor: lots.decor,
  }).from(lots).where(userIds && inArray(lots.userId, userIds)).all();
  const attractionRows = ctx.db.select({
    userId: attractions.userId, kind: attractions.kind, level: attractions.level,
  }).from(attractions).where(userIds && inArray(attractions.userId, userIds)).all();

  const lotById = new Map(lotRows.map((l) => [l.id, l]));
  const lotsByUser = new Map<string, typeof lotRows>();
  for (const l of lotRows) {
    let arr = lotsByUser.get(l.userId);
    if (!arr) { arr = []; lotsByUser.set(l.userId, arr); }
    arr.push(l);
  }

  // A missing catalog entry in one park must not break every other park’s board.
  const roster = new Set(allSpecies().map(s => s.id));
  const speciesByUser = new Map<string, Set<string>>();
  for (const d of dinoRows) {
    const lot = d.lotId != null ? lotById.get(d.lotId) : undefined;
    if (!lot || lot.userId !== d.userId || lot.type !== 'paddock') continue;
    if (!roster.has(d.speciesId) || speciesByUser.get(d.userId)?.has(d.speciesId)) continue;
    const resident = clockDino(d, lot);
    if (!resident.paddock || escapeMoment(resident, now) !== null) continue;
    let set = speciesByUser.get(d.userId);
    if (!set) { set = new Set(); speciesByUser.set(d.userId, set); }
    set.add(d.speciesId);
  }

  const drawByUser = new Map<string, number>();
  for (const r of attractionRows) {
    // Retired attraction kinds contribute zero. Clamp levels above the known table.
    const draw = levelValue(attractionFor(r.kind)?.draw, r.level, 0);
    drawByUser.set(r.userId, (drawByUser.get(r.userId) ?? 0) + draw);
  }

  // Candidates are the union of every user who appears in any of the three reads —
  // never derived from the formula's own zero cases (e.g. skipping anyone with 0
  // distinct species), which would silently couple this loop to attendanceFrom's
  // internals instead of just calling it.
  const candidateIds = new Set<string>();
  for (const d of dinoRows) candidateIds.add(d.userId);
  for (const r of attractionRows) candidateIds.add(r.userId);
  for (const l of lotRows) candidateIds.add(l.userId);

  const out = new Map<string, Attendance>();
  for (const userId of candidateIds) {
    const distinctSpecies = speciesByUser.get(userId)?.size ?? 0;
    const drawTotal = drawByUser.get(userId) ?? 0;
    const vcLevel = facilityLevel(lotsByUser.get(userId) ?? [], 'visitor_center');
    out.set(userId, { attendance: attendanceFrom(distinctSpecies, drawTotal, vcLevel), distinctSpecies, drawTotal, vcLevel });
  }
  return out;
}
