import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { schema } from '../../core/db/index.js';
import type { Ctx } from '../../core/context.js';
import { track } from '../../core/stats.js';
import { parkControlKey } from '../park/control-key.js';
import { attendanceOf } from '../park/attendance.js';
import { InsufficientFundsError } from '../../core/economy.js';
import { levelValue } from '../park/service.js';
import { recomputeRating } from '../park/rating.js';
import { ATTRACTIONS, attractionFor, type AttractionDef } from '../../data/attractions.js';
import { ATTENDANCE_MILESTONES, milestonesUpTo, type MilestoneDef } from '../../data/attendance.js';
export class UnknownAttractionError extends Error {}
/** Carries the attraction's display name so the caller can name it. */
export class AttractionLockedError extends Error {}
export class DuplicateAttractionError extends Error {}
export class AttractionMaxedError extends Error {}

export function attractionRows(ctx: Ctx, userId: string) {
  return ctx.db.select().from(schema.attractions)
    .where(eq(schema.attractions.userId, userId)).all();
}

function highWaterOf(ctx: Ctx, userId: string): number {
  return ctx.db.select().from(schema.users)
    .where(eq(schema.users.discordId, userId)).get()?.attendanceHighWater ?? 0;
}

export class AttractionQuoteError extends Error {}

// Preview and commit use the same terms. Only the latter holds a write lock.
export function quoteAttraction(ctx: Ctx, userId: string, kind: string, expectedId?: string) {
  const def = attractionFor(kind);
  if (!def) throw new UnknownAttractionError(kind);
  const park = parkControlKey(ctx, userId);
  if (!park) throw new AttractionQuoteError('Open your park with /park view first.');
  const owned = attractionRows(ctx, userId).find(row => row.kind === kind);
  if (owned && owned.level >= def.maxLevel) throw new AttractionMaxedError(def.name);
  const level = owned ? owned.level + 1 : 1;
  const cost = owned ? levelValue(def.upgradeCosts, owned.level, 0) : def.buildCost;
  const customId = `guests:buy:${userId}:${kind}:${level}:${cost}:${park}`;
  if (expectedId !== undefined && customId !== expectedId) {
    throw new AttractionQuoteError('This confirmation is no longer current. Check /guests view or open /guests build again.');
  }
  const user = ctx.db.select({ cash: schema.users.cash, best: schema.users.attendanceHighWater }).from(schema.users)
    .where(eq(schema.users.discordId, userId)).get();
  if (!user) throw new AttractionQuoteError('Open your park with /park view first.');
  if (!owned && user.best < def.unlockAt && attendanceOf(ctx, userId).attendance < def.unlockAt) {
    throw new AttractionLockedError(def.name);
  }
  if (user.cash < cost) throw new InsufficientFundsError('cash', cost, user.cash);
  return { def, cost, level, customId };
}

export function confirmAttraction(ctx: Ctx, userId: string, kind: string, customId: string, recordPurchase?: () => void) {
  return ctx.db.transaction(() => {
    const quote = quoteAttraction(ctx, userId, kind, customId);
    if (quote.level === 1) buildAttraction(ctx, userId, kind);
    else upgradeAttraction(ctx, userId, kind);
    recordPurchase?.();
    return quote;
  }, { behavior: 'immediate' });
}

// Hold the write lock before checking eligibility or prices. Commit the debit,
// attraction, progress and derived park scores together.
export function buildAttraction(ctx: Ctx, userId: string, kind: string): AttractionDef {
  const def = attractionFor(kind);
  if (!def) throw new UnknownAttractionError(kind);

  return ctx.db.transaction(() => {
    // Older parks may have earned the unlock before attendance was recorded.
    if (highWaterOf(ctx, userId) < def.unlockAt) {
      recomputeRating(ctx, userId);
      if (highWaterOf(ctx, userId) < def.unlockAt) throw new AttractionLockedError(def.name);
    }
    if (attractionRows(ctx, userId).some(row => row.kind === kind)) {
      throw new DuplicateAttractionError(def.name);
    }
    const now = ctx.now();
    ctx.economy.apply(userId, { cash: -def.buildCost }, `attraction:${kind}`, now);
    ctx.db.insert(schema.attractions)
      .values({ userId, kind, level: 1, builtAt: now }).run();
    track(ctx, userId, 'attractions_built', 1);
    recomputeRating(ctx, userId);
    return def;
  }, { behavior: 'immediate' });
}

export function upgradeAttraction(ctx: Ctx, userId: string, kind: string): { def: AttractionDef; level: number } {
  const def = attractionFor(kind);
  if (!def) throw new UnknownAttractionError(kind);

  return ctx.db.transaction(() => {
    const row = ctx.db.select().from(schema.attractions)
      .where(and(eq(schema.attractions.userId, userId), eq(schema.attractions.kind, kind))).get();
    if (!row) throw new UnknownAttractionError(kind);
    if (row.level >= def.maxLevel) throw new AttractionMaxedError(def.name);
    const cost = levelValue(def.upgradeCosts, row.level, 0);
    const level = row.level + 1;
    ctx.economy.apply(userId, { cash: -cost }, `attraction:${kind}:${level}`, ctx.now());
    ctx.db.update(schema.attractions).set({ level })
      .where(eq(schema.attractions.id, row.id)).run();
    recomputeRating(ctx, userId);
    return { def, level };
  }, { behavior: 'immediate' });
}

/** Every kind the player could build right now, for the catalog embed and autocomplete. */
export function buildableKinds(ctx: Ctx, userId: string): AttractionDef[] {
  const highWater = highWaterOf(ctx, userId);
  const owned = new Set(attractionRows(ctx, userId).map((r) => r.kind));
  return Object.values(ATTRACTIONS).filter((d) => highWater >= d.unlockAt && !owned.has(d.kind));
}

export class MilestoneUnavailableError extends Error {}

function claimedSet(ctx: Ctx, userId: string): Set<number> {
  return new Set(ctx.db.select().from(schema.attendanceClaims)
    .where(eq(schema.attendanceClaims.userId, userId)).all().map((r) => r.milestone));
}

/** Crossed and not yet claimed. Read-only. */
export function claimableMilestones(ctx: Ctx, userId: string): MilestoneDef[] {
  const claimed = claimedSet(ctx, userId);
  return milestonesUpTo(highWaterOf(ctx, userId)).filter((m) => !claimed.has(m.at));
}

/**
 * The next genuinely-unclaimed rung, for the "nothing to claim yet" hint only. Derived
 * from the high-water and the claimed set — NEVER from live attendance (attendanceOf),
 * which can fall (sold or escaped dinos) while the high-water and the claimed set can
 * only ever grow. A milestone at or below the high-water and still unclaimed would show
 * up in claimableMilestones instead, so this only ever names a rung genuinely ahead.
 */
export function nextMilestone(ctx: Ctx, userId: string): MilestoneDef | null {
  const highWater = highWaterOf(ctx, userId);
  const claimed = claimedSet(ctx, userId);
  return ATTENDANCE_MILESTONES.find((m) => m.at > highWater && !claimed.has(m.at)) ?? null;
}

// Keep the underlying park key out of the card. The version occupies the old
// numeric threshold position so older handlers also refuse these controls.
export function milestoneClaimId(userId: string, park: string, milestone: MilestoneDef): string {
  const token = createHash('sha256').update(JSON.stringify([userId, park, milestone])).digest('base64url').slice(0, 22);
  return `guests:claim:${userId}:v2:${milestone.at}:${token}`;
}

/** Recheck the entire offer before progress, then commit the grant and claim together. */
export function claimMilestone(ctx: Ctx, userId: string, customId: string, prepare?: (at: number) => Ctx): MilestoneDef {
  const at = Number(customId.split(':')[4]);
  return ctx.db.transaction(() => {
    const park = parkControlKey(ctx, userId);
    const def = ATTENDANCE_MILESTONES.find(m => m.at === at);
    if (!park || !def || customId !== milestoneClaimId(userId, park, def) ||
        highWaterOf(ctx, userId) < at || claimedSet(ctx, userId).has(at)) {
      throw new MilestoneUnavailableError('That reward is no longer available. Reopen /guests claim.');
    }
    const now = ctx.now();
    prepare?.(now);
    const { cash, shards, foods, egg } = def.reward;
    ctx.economy.apply(userId, { cash, shards, foods }, `milestone:${def.at}`, now);
    if (egg) {
      ctx.db.insert(schema.eggs).values({
        userId, rarity: egg, speciesId: null, source: 'guests', obtainedAt: now,
      }).run();
    }
    ctx.db.insert(schema.attendanceClaims)
      .values({ userId, milestone: def.at, claimedAt: now }).run();
    return def;
  }, { behavior: 'immediate' });
}
