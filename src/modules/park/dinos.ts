import { randomUUID } from 'node:crypto';
import { and, eq, ne } from 'drizzle-orm';
import { schema } from '../../core/db/index.js';
import type { Ctx } from '../../core/context.js';
import { getSpecies } from '../../data/species/index.js';
import { DECOR, ratedDecorCount } from '../../data/decor.js';
import { PADDOCKS } from '../../data/paddocks.js';
import type { Diet } from '../../data/types.js';
import { comfortAt, escapeAt, enrichmentAt, hungerAgeMs } from '../../core/clock.js';
import { defangLinks, individualName } from '../../core/text.js';
import { toClockDinos, type Lot } from './service.js';
import { settleEscapes } from './escapes.js';
import { habitatChange } from './clock-state.js';
import { withIncomeChange } from './income.js';
import { liveRating, recomputeRating } from './rating.js';

export class AssignError extends Error {}
export class AlreadyHousedError extends AssignError {}
export class DietMismatchError extends Error {
  constructor(public speciesName: string, public dinoDiet: Diet, public paddockName: string) {
    super(`${speciesName} is a ${dinoDiet} — ${paddockName} halves its comfort: it earns less and escapes sooner.`);
  }
}
export function paddockCapacity(level: number): number { return 2 * level; }

/**
 * The two AssignError texts a caller may hand a player VERBATIM.
 *
 * Both name a condition the player can act on right now — free a slot, rescue the dino —
 * so a follow-through button that swallowed them into a generic staleness line would be
 * telling the player the wrong thing. Every other AssignError text describes an id that
 * should never have been clickable, and those DO belong behind a staleness line.
 *
 * Constants rather than literals at the throw sites because the handler that decides which
 * ones pass through compares against them: two copies of a sentence, one in a throw and one
 * in a Set, drift the first time somebody edits the wording, and nothing fails.
 */
export const PADDOCK_FULL = 'That paddock is full.';
export const DINO_ESCAPED = 'That dino has escaped — rescue it first.';

/**
 * Would `lot` take one more dino of `diet`, given `occupants` already in it?
 *
 * The ONE place the assign rule — paddock, diet match, room — is written down, because it
 * gets asked in two opposite directions and a change to either half has to move both:
 *
 *   dino fixed, lots vary  → eligiblePaddocks below, which picks the shape of the hatch
 *                            reveal's Assign control
 *   lot fixed, dinos vary  → the /build follow-through's picker, which asks this once per
 *                            candidate dino, with that dino's own diet
 *
 * Neither direction is the authority and neither may claim to be: assignDino re-reads and
 * re-checks all three conditions itself and is the only thing standing between a forged id
 * and the database.
 *
 * `lot.type === 'paddock'` MUST stay the first term. PADDOCKS is a null-prototype map, so
 * PADDOCKS[<a facility kind>] is undefined and reading .diet off it throws a TypeError
 * rather than degrading to false. Reordering these two is a crash, not a miss.
 *
 * `occupants` is the CALLER's count and is never re-read here, because the two directions
 * count differently: a dino being MOVED must be excluded from the paddock it already sits
 * in — assignDino does exactly that with ne(schema.dinos.id, dinoId) — while a picker
 * choosing among unassigned dinos has nobody to exclude.
 */
export function paddockAccepts(lot: Lot, diet: Diet, occupants: number): boolean {
  return lot.type === 'paddock'
    && PADDOCKS[lot.kind].diet === diet
    && occupants < paddockCapacity(lot.level);
}

function ownedPaddock(ctx: Ctx, userId: string, lotId: number): Lot {
  const lot = ctx.db.select().from(schema.lots)
    .where(and(eq(schema.lots.id, lotId), eq(schema.lots.userId, userId))).get();
  if (!lot) throw new AssignError('You do not own that lot.');
  if (lot.type !== 'paddock') throw new AssignError('Dinos can only go in paddocks.');
  return lot;
}

export function assignDino(ctx: Ctx, userId: string, dinoId: number, lotId: number, opts: {
  allowMismatch?: boolean; firstHome?: boolean; prepareAction?: (at: number) => Ctx;
} = {}) {
  return withIncomeChange(ctx, [userId], now => {
    settleEscapes(ctx, userId, now);
    const dino = ctx.db.select().from(schema.dinos)
      .where(and(eq(schema.dinos.id, dinoId), eq(schema.dinos.userId, userId))).get();
    if (!dino) throw new AssignError('You do not own that dino.');
    if (opts.firstHome && dino.lotId !== null) throw new AlreadyHousedError(`Already assigned to lot #${dino.lotId}.`);
    if (dino.escapedAt !== null) throw new AssignError(DINO_ESCAPED);
    const lot = ownedPaddock(ctx, userId, lotId);
    const occupants = ctx.db.select().from(schema.dinos)
      .where(and(eq(schema.dinos.userId, userId), eq(schema.dinos.lotId, lotId), ne(schema.dinos.id, dinoId))).all().length;
    if (occupants >= paddockCapacity(lot.level)) throw new AssignError(PADDOCK_FULL);
    const species = getSpecies(dino.speciesId);
    const paddock = PADDOCKS[lot.kind];
    if (!opts.allowMismatch && paddock.diet !== species.diet)
      throw new DietMismatchError(species.name, species.diet, paddock.name);
    const clock = dino.lotId === null ? { lastFedAt: now - dino.storedHungerAgeMs, storedHungerAgeMs: 0 } : {};
    const habitatClock = dino.lotId === lotId ? dino.habitatClock : habitatChange(ctx, dino, now);
    // A read-only pre-dispatch attempt may have failed. Housing changes the daily
    // income target, so establish the baseline before moving the animal.
    const prepared = { ...(opts.prepareAction?.(now) ?? ctx), now: () => now };
    prepared.preparePlayerProgress?.(prepared, userId);
    ctx.db.update(schema.dinos).set({ lotId, ...clock, habitatClock, pendingAssignment: null })
      .where(eq(schema.dinos.id, dinoId)).run();
    recomputeRating(prepared, userId);
    return { name: individualName(dino.nickname, species.name), lotId, paddock: paddock.name };
  });
}

// Keep one durable decision per dinosaur. The inner assignment savepoint rolls back
// on mismatch, so previewing another habitat cannot move the animal or settle income.
export function requestAssignment(ctx: Ctx, userId: string, dinoId: number, lotId: number) {
  return ctx.db.transaction(() => {
    try {
      return { assigned: true as const, ...assignDino(ctx, userId, dinoId, lotId) };
    } catch (error) {
      if (!(error instanceof DietMismatchError)) throw error;
      const dino = ctx.db.select().from(schema.dinos)
        .where(and(eq(schema.dinos.id, dinoId), eq(schema.dinos.userId, userId))).get()!;
      const target = ownedPaddock(ctx, userId, lotId);
      const token = randomUUID();
      ctx.db.update(schema.dinos).set({ pendingAssignment: {
        token, lotId, kind: target.kind, from: dino.lotId, expiresAt: ctx.now() + 10 * 60_000,
      } }).where(eq(schema.dinos.id, dinoId)).run();
      return { assigned: false as const, token, name: individualName(dino.nickname, error.speciesName),
        diet: error.dinoDiet, paddock: error.paddockName };
    }
  }, { behavior: 'immediate' });
}

export const STALE_HOUSING = 'This assignment is no longer current. Open /dino assign to choose a paddock.';

export function answerAssignment(ctx: Ctx, userId: string, dinoId: number, token: string, confirm: boolean,
  prepareAction?: (at: number) => Ctx) {
  return ctx.db.transaction(() => {
    const now = ctx.now();
    const dino = ctx.db.select().from(schema.dinos)
      .where(and(eq(schema.dinos.id, dinoId), eq(schema.dinos.userId, userId))).get();
    const offer = dino?.pendingAssignment;
    if (!dino || !offer || offer.token !== token || offer.from !== dino.lotId || now >= offer.expiresAt)
      throw new AssignError(STALE_HOUSING);
    // The first valid answer consumes this warning even if Discord loses the update.
    ctx.db.update(schema.dinos).set({ pendingAssignment: null }).where(eq(schema.dinos.id, dinoId)).run();
    if (!confirm) return { message: 'Assignment cancelled.' };
    // Keep elapsed escapes when the nested move savepoint refuses this animal or destination.
    if (settleEscapes(ctx, userId, now).includes(dinoId)) return { message: DINO_ESCAPED };
    try {
      const target = ownedPaddock(ctx, userId, offer.lotId);
      if (target.kind !== offer.kind || PADDOCKS[target.kind].diet === getSpecies(dino.speciesId).diet)
        return { message: STALE_HOUSING };
      return { moved: assignDino({ ...ctx, now: () => now }, userId, dinoId, offer.lotId,
        { allowMismatch: true, prepareAction }) };
    } catch (error) {
      // A full or removed destination needs a new decision. A database failure rolls back the answer.
      if (error instanceof AssignError) return { message: error.message };
      throw error;
    }
  }, { behavior: 'immediate' });
}

/**
 * The paddocks this dino could be assigned to right now, decided through paddockAccepts.
 *
 * A MINT-SIDE chooser, not a barrier: it picks which of assignRow's three shapes to mint,
 * and assignDino independently refuses everything it filters out. What it buys is that the
 * control a player is OFFERED and the rule that executes come from one definition — in
 * particular the diet term, which is what keeps an off-diet paddock off a one-press
 * follow-through at all. The wrong-habitat "Assign anyway" confirm stays reachable from
 * /dino assign only.
 *
 * Returns [] rather than throwing for a dino that is unowned, escaped, or named by a junk
 * segment: every caller is a mint site deciding which control to offer, and "offer nothing"
 * is the right answer to all three. Number('x') is NaN, which better-sqlite3 binds as a
 * legal no-match, so a forged id lands in the `!dino` arm rather than crashing.
 */
export function eligiblePaddocks(ctx: Ctx, userId: string, dinoId: number): Lot[] {
  const dino = ctx.db.select().from(schema.dinos)
    .where(and(eq(schema.dinos.id, dinoId), eq(schema.dinos.userId, userId))).get();
  if (!dino || dino.escapedAt !== null) return [];
  const diet = getSpecies(dino.speciesId).diet;
  const lots = ctx.db.select().from(schema.lots)
    .where(eq(schema.lots.userId, userId)).all();
  const owned = ctx.db.select().from(schema.dinos)
    .where(eq(schema.dinos.userId, userId)).all();
  return lots.filter((l) => paddockAccepts(
    l, diet, owned.filter((d) => d.lotId === l.id && d.id !== dinoId).length));
}

export function unassignDino(ctx: Ctx, userId: string, dinoId: number) {
  return withIncomeChange(ctx, [userId], now => {
    settleEscapes(ctx, userId, now);
    const dino = ctx.db.select().from(schema.dinos)
      .where(and(eq(schema.dinos.id, dinoId), eq(schema.dinos.userId, userId))).get();
    if (!dino) throw new AssignError('You do not own that dino.');
    ctx.preparePlayerProgress?.({ ...ctx, now: () => now }, userId);
    ctx.db.update(schema.dinos).set({ lotId: null, pendingAssignment: null, storedHungerAgeMs: hungerAgeMs(dino, now), habitatClock: habitatChange(ctx, dino, now) }).where(eq(schema.dinos.id, dinoId)).run();
    recomputeRating(ctx, userId);
    return individualName(dino.nickname, getSpecies(dino.speciesId).name);
  });
}

export function decorateLot(ctx: Ctx, userId: string, lotId: number, decorKind: string) {
  return withIncomeChange(ctx, [userId], now => {
    const lot = ownedPaddock(ctx, userId, lotId);
    const def = DECOR[decorKind];
    if (!Object.hasOwn(DECOR, decorKind)) throw new AssignError('Unknown decoration.');
    // Check the current lot inside the same transaction as the charge and edit.
    if (lot.decor.includes(decorKind)) throw new AssignError(`This paddock already has a ${def.name}. No cash spent.`);
    ctx.economy.apply(userId, { cash: -def.cost }, `decorate:${decorKind}`, now);
    // Compare live scores at one instant. A sixth kind can improve habitat
    // fit even though it adds no direct decoration credit.
    const at = { ...ctx, now: () => now };
    const before = liveRating(at, userId);
    settleEscapes(ctx, userId, now);
    const residents = ctx.db.select().from(schema.dinos).where(and(eq(schema.dinos.userId, userId), eq(schema.dinos.lotId, lotId))).all();
    for (const d of residents) {
      ctx.db.update(schema.dinos).set({ habitatClock: habitatChange(ctx, d, now, lot) }).where(eq(schema.dinos.id, d.id)).run();
    }
    const decor = [...lot.decor, decorKind];
    ctx.db.update(schema.lots).set({ decor }).where(eq(schema.lots.id, lotId)).run();
    const { rating } = recomputeRating(at, userId);
    const counted = ratedDecorCount(decor);
    return {
      item: def.name, cost: def.cost, lotId, paddock: lot.name,
      counted, addedCredit: counted > ratedDecorCount(lot.decor), before, rating,
    };
  });
}

export const MAX_NICKNAME = 32;

export function renameDino(ctx: Ctx, userId: string, dinoId: number, nickname: string | null): void {
  // Defanged between the trim and the length check, the same way setMotto is: a nickname
  // reaches public battle embeds, where `[text](url)` renders as a masked link. Defanging
  // only lengthens, so running it before the guard is what keeps MAX_NICKNAME true of what
  // is stored.
  const trimmed = defangLinks(nickname?.trim() ?? '');
  if (trimmed.length > MAX_NICKNAME) throw new AssignError(`Nicknames are at most ${MAX_NICKNAME} characters.`);
  // A trade can transfer the same ID. Check ownership in the write itself.
  const renamed = ctx.db.update(schema.dinos).set({ nickname: trimmed === '' ? null : trimmed, pendingAssignment: null })
    .where(and(eq(schema.dinos.id, dinoId), eq(schema.dinos.userId, userId))).run();
  if (!renamed.changes) throw new AssignError('You do not own that dino.');
}

export function listDinos(ctx: Ctx, userId: string) {
  const { clockDinos, dinos } = toClockDinos(ctx, userId);
  return dinos.map((d, i) => ({
    dino: d,
    species: getSpecies(d.speciesId),
    comfort: comfortAt(clockDinos[i], ctx.now()),
    enrichment: enrichmentAt(clockDinos[i]),
    escapeAt: escapeAt(clockDinos[i]),
    mismatch: clockDinos[i].paddock !== null && clockDinos[i].paddock!.diet !== clockDinos[i].species.diet,
  }));
}

/**
 * The dinos that could move into `lotId` right now: owned, unassigned, not escaped, and eating
 * what this paddock serves. Returns null when `lotId` is not an owned paddock — a read helper,
 * so a lot that is gone is an answer, not an exception.
 *
 * This is the LOT-FIXED direction. `eligiblePaddocks` above is the dino-fixed one (one dino,
 * which paddocks accept it). Neither is THE definition of eligibility: `paddockAccepts` is, and
 * both call it, so a change to the capacity rule or the diet rule cannot move only one of them.
 *
 * The occupancy count passed to `paddockAccepts` here excludes NOTHING, and that asymmetry is
 * deliberate. The dino-fixed direction mirrors assignDino's `ne(schema.dinos.id, dinoId)` and
 * drops the dino being MOVED from the count, or a paddock a dino already lives in would hide
 * itself the moment it filled. Here the dino has not been chosen yet and is by construction
 * unassigned, so every occupant counts against the room this menu is about to offer.
 *
 * Off-diet dinos are deliberately absent. The wrong-habitat "Assign anyway" confirm stays
 * reachable only from /dino assign, so a one-click follow-through can never halve a dino's
 * comfort in a single press.
 *
 * Three facts ride back, not one, because they send the player to three different screens and
 * quoting the wrong one is a false statement rather than a vague one — the same split feedDino
 * makes in src/modules/care/service.ts:
 *   - `hasRoom` answers the paddock question, so a caller never carries a capacity of its own;
 *   - `ofDiet` is the WHOLE cohort of that diet, housed and escaped included, so a caller can
 *     say "you own no herbivores yet" instead of telling a brand-new player that every
 *     herbivore they own is housed;
 *   - `dinos` is the offerable subset.
 * One roster read serves all three; do not add a second query to recover `ofDiet`.
 *
 * PADDOCKS is null-prototype and holds no facility kinds, so `PADDOCKS[lot.kind].diet` would
 * throw a TypeError on a facility row: the `type !== 'paddock'` return above it is load-bearing
 * ordering, not a tidy-up.
 */
export function assignableDinosFor(ctx: Ctx, userId: string, lotId: number):
    { lot: Lot; hasRoom: boolean; ofDiet: Array<typeof schema.dinos.$inferSelect>;
      dinos: Array<typeof schema.dinos.$inferSelect> } | null {
  const lot = ctx.db.select().from(schema.lots)
    .where(and(eq(schema.lots.id, lotId), eq(schema.lots.userId, userId))).get();
  if (!lot || lot.type !== 'paddock') return null;
  const diet = PADDOCKS[lot.kind].diet;
  const owned = ctx.db.select().from(schema.dinos)
    .where(eq(schema.dinos.userId, userId)).all();
  const ofDiet = owned.filter((d) => getSpecies(d.speciesId).diet === diet);
  return {
    lot,
    hasRoom: paddockAccepts(lot, diet, owned.filter((d) => d.lotId === lot.id).length),
    ofDiet,
    dinos: ofDiet.filter((d) => d.lotId === null && d.escapedAt === null),
  };
}
