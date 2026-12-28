import { eq } from 'drizzle-orm';
import { schema } from '../../core/db/index.js';
import type { Ctx } from '../../core/context.js';
import type { Rarity } from '../../data/types.js';
import { getSpecies } from '../../data/species/index.js';
import { landmarkFor } from '../../data/landmarks.js';
import { attractionFor } from '../../data/attractions.js';
import { PADDOCKS } from '../../data/paddocks.js';
import { FACILITIES } from '../../data/facilities.js';
import { liveRating } from './rating.js';
import { lotSlots } from '../../data/progression.js';
import { settleEscapes } from './escapes.js';
import { clockDino } from './clock-state.js';
import { escapeMoment } from '../../core/clock.js';
import { seasonFor, type Season } from '../../core/world.js';

export interface SnapshotDino { speciesId: string; rarity: Rarity; escaped: boolean }
export interface SnapshotLot {
  id?: number; type: 'paddock' | 'facility'; kind: string; name: string;
  level: number; decorCount: number; dinos: SnapshotDino[];
}
export interface ParkSnapshot {
  parkName: string; cash: number | null; parkRating: number;
  dinoCount: number; escapedCount: number; lotCap: number;
  // Cosmetic season the map's ground art draws for — optional so an older or synthetic
  // snapshot with no season resolves to the base (non-seasonal) ground art in draw.ts,
  // rather than requiring every literal ParkSnapshot in the codebase to name one.
  season?: Season;
  // Cosmetic landmark tier the map draws a monument for — optional for the same reason
  // season is: two hand-built ParkSnapshot literals in the render tests would otherwise
  // fail to typecheck, and a snapshot built before this feature must still render.
  // Omitted entirely at tier 0, so a park with no landmark produces byte-identical output.
  landmarkTier?: number;
  // Built attractions, drawn as cells after the landmark cell — optional for the same
  // reason season and the tier field above are: a required field fails only
  // `npm run typecheck`, not build or test, and several hand-built ParkSnapshot literals
  // and `as never` casts in the render tests would not error at all. Omitted entirely
  // when a park has built none, so that park renders byte-identical output. Plain
  // `{ kind, level }` objects only — never a raw Drizzle row — because this snapshot
  // crosses a postMessage worker boundary and must stay structuredClone-able.
  attractions?: Array<{ kind: string; level: number }>;
  lots: SnapshotLot[];
}

// Follow the map's reading order. Use catalog names so the same text is safe in a
// visitor's embed. Cash, roster, IDs and care status belong to the private dashboard.
export function describeGrounds(snapshot: ParkSnapshot): string {
  const cells = snapshot.lots.map(lot => {
    const name = PADDOCKS[lot.kind]?.name ?? FACILITIES[lot.kind]?.name ?? lot.type;
    return `${name} level ${lot.level}`;
  });
  if (snapshot.lots.length < snapshot.lotCap) cells.push('Open lot — use /build');
  const monument = landmarkFor(snapshot.landmarkTier ?? 0);
  if (monument) cells.push(monument.name);
  for (const { kind, level } of snapshot.attractions ?? []) {
    cells.push(`${attractionFor(kind)?.name ?? 'Guest attraction'} level ${level}`);
  }
  const grounds = cells.length ? cells.join('. ') + '.' : 'No structures yet.';
  // Leave space in the 1,024-character embed field for the counts above the map.
  return grounds.length <= 900 ? grounds : grounds.slice(0, 899) + '…';
}

type MapSource = 'owner' | 'showcase' | 'help';

// Only the dashboard settles escapes. Help reads one consistent snapshot
// and releases the read transaction before sending it to the renderer.
export function buildParkSnapshot(ctx: Ctx, userId: string, source: MapSource = 'owner'): ParkSnapshot {
  if (source === 'help') {
    return ctx.db.transaction(() => {
      const now = ctx.now();
      return readSnapshot({ ...ctx, now: () => now }, userId, source);
    }, { behavior: 'deferred' });
  }
  if (source === 'owner') settleEscapes(ctx, userId);
  return readSnapshot(ctx, userId, source);
}

function readSnapshot(ctx: Ctx, userId: string, source: MapSource): ParkSnapshot {
  const owner = source === 'owner' || source === 'help';
  const user = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, userId)).get();
  if (!user) throw new Error(`No park for user ${userId}`);
  const lots = ctx.db.select().from(schema.lots).where(eq(schema.lots.userId, userId)).all();
  const dinos = owner ? ctx.db.select().from(schema.dinos).where(eq(schema.dinos.userId, userId)).all() : [];
  const attractionRows = ctx.db.select().from(schema.attractions)
    .where(eq(schema.attractions.userId, userId)).all();

  const helpLots = source === 'help' ? new Map(lots.map(lot => [lot.id, lot])) : undefined;
  const byLot = new Map<number, SnapshotDino[]>();   // key: lotId (0 = unassigned)
  let escapedCount = 0;
  for (const d of dinos) {
    const escaped = helpLots
      ? escapeMoment(clockDino(d, d.lotId === null ? null : helpLots.get(d.lotId)), ctx.now()) !== null
      : d.escapedAt !== null;
    if (escaped) escapedCount++;
    const sd: SnapshotDino = { speciesId: d.speciesId, rarity: getSpecies(d.speciesId).rarity, escaped };
    const key = d.lotId ?? 0;
    let arr = byLot.get(key);
    if (!arr) { arr = []; byLot.set(key, arr); }
    arr.push(sd);
  }

  return {
    parkName: user.parkName, cash: owner ? user.cash : null, parkRating: liveRating(ctx, userId),
    dinoCount: dinos.length, escapedCount, lotCap: owner ? lotSlots(user.ratingHighWater) : lots.length,
    season: seasonFor(ctx.now()),
    ...(user.landmarkTier > 0 ? { landmarkTier: user.landmarkTier } : {}),
    ...(attractionRows.length > 0
      ? { attractions: attractionRows.map((r) => ({ kind: r.kind, level: r.level })) }
      : {}),
    lots: lots.map((l) => ({
      ...(owner ? { id: l.id } : {}), type: l.type, kind: l.kind, name: l.name, level: l.level,
      decorCount: l.decor.length, dinos: byLot.get(l.id) ?? [],
    })),
  };
}
