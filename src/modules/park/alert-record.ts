import { createHash } from 'node:crypto';
import { and, eq, lt, ne } from 'drizzle-orm';
import { schema } from '../../core/db/index.js';
import type { CareDeliveryOutcome } from '../../core/notify.js';
import type { Ctx } from '../../core/context.js';
import { parkControlKey } from './control-key.js';
import { ESCAPE_WARN_MS } from '../../core/clock.js';

// Alert consent follows the account, including through admin progress resets.
// A migrated account may have a null instance. Reopening after deletion always
// creates a new UUID, even if the same Discord user returns in the same instant.
export function alertAccountKey(userId: string, instance: string | null): string {
  return createHash('sha256').update(JSON.stringify([userId, instance])).digest('base64url').slice(0, 22);
}

export type AlertKind = 'escape' | 'income_cap' | 'season_end';
export type EscapeTier = 'heads_up' | 'last_call';

/** Last call lead. Deliberately separate from ESCAPE_WARN_MS, which is reused as the
 *  heads-up lead so the DM lands at exactly the instant /park view starts badging. */
export const ESCAPE_LAST_CALL_MS = 3_600_000;

/** MOST URGENT FIRST. alert-detect picks the first tier whose lead the dino is inside,
 *  and the reservation collapses every LESS urgent tier behind it. Reversing this list
 *  classifies every dino as heads_up and the last call never fires. */
export const ESCAPE_TIERS: ReadonlyArray<{ tier: EscapeTier; leadMs: number }> = [
  { tier: 'last_call', leadMs: ESCAPE_LAST_CALL_MS },
  { tier: 'heads_up', leadMs: ESCAPE_WARN_MS },
];

export const ALERT_RECORD_TTL_MS = 30 * 86_400_000;

/** How long before a season ends the nudge may fire. */
export const SEASON_END_WARN_MS = 3 * 86_400_000;

/**
 * How far an alert instant may move before it counts as a genuinely new instant.
 *
 * Enrichment moves a dino's escapeAt by only 34-65 minutes (one or two rungs), which
 * leaves it inside the 12h heads-up window — so an exact firedForMs comparison would
 * send a fresh DM on every decor purchase, up to four an hour at SWEEP_MS. Two hours
 * sits above the largest enrichment move and below the smallest move any care action
 * produces: feeding shifts the instant by a day or more and usually clear of the
 * window entirely, and an income-cap capAt only moves when lastCollectAt moves (by at
 * least capHours, 8h) or the Visitor Center is upgraded (by 4h).
 *
 * Row existence alone is NOT an alternative: it would suppress the legitimate case
 * where a fed dino leaves the window and later re-enters it with a genuinely new
 * instant, which is exactly what comparing firedForMs exists to prevent.
 */
export const ALERT_INSTANT_EPSILON_MS = 2 * 3_600_000;

export interface CareAlertKey { kind: AlertKind; refId: number; tier: string; firedForMs: number }
const MAX_ATTEMPTS = 2;
export const CARE_RETRY_DELAY_MS = 15 * 60_000;

function keyWhere(userId: string, kind: AlertKind, refId: number, tier: string) {
  return and(eq(schema.alertsSent.userId, userId), eq(schema.alertsSent.kind, kind),
    eq(schema.alertsSent.refId, refId), eq(schema.alertsSent.tier, tier));
}

function matchingRecord(ctx: Ctx, userId: string, key: CareAlertKey) {
  const row = ctx.db.select().from(schema.alertsSent).where(keyWhere(userId, key.kind, key.refId, key.tier)).get();
  return row && Math.abs(row.firedForMs - key.firedForMs) <= ALERT_INSTANT_EPSILON_MS ? row : undefined;
}

function nextAttempt(ctx: Ctx, userId: string, key: CareAlertKey, now: number): number | null {
  // A delivered heads-up may predate a last call for a slightly shifted escape.
  const row = matchingRecord(ctx, userId, key);
  if (key.kind === 'escape' && key.tier === 'heads_up') {
    const urgent = matchingRecord(ctx, userId, { ...key, tier: 'last_call' });
    if (urgent && urgent.deliveryState !== 'muted' && urgent.deliveryState !== 'obsolete') return null;
    if (urgent && row?.deliveryState === 'covered' && row.attempts === 0) return 1;
  }
  if (!row || row.deliveryState === 'muted') return 1;
  // No submission took place. Reuse this attempt, preserving earlier failed attempts.
  if (row.deliveryState === 'obsolete') return row.attempts;
  if (row.deliveryState === 'retryable' && row.attempts < MAX_ATTEMPTS && now - row.sentAt >= CARE_RETRY_DELAY_MS) return row.attempts + 1;
  return null;
}

// Existing records predate delivery outcomes. They continue to suppress their original alert.
export function alreadySent(
  ctx: Ctx, userId: string, kind: AlertKind, refId: number, tier: string, firedForMs: number, now = ctx.now(),
): boolean {
  return nextAttempt(ctx, userId, { kind, refId, tier, firedForMs }, now) === null;
}

function writeRecord(ctx: Ctx, userId: string, key: CareAlertKey, deliveryState: schema.CareDeliveryState, attempts: number, sentAt: number) {
  const values = { firedForMs: key.firedForMs, deliveryState, attempts, sentAt };
  ctx.db.insert(schema.alertsSent).values({ userId, kind: key.kind, refId: key.refId, tier: key.tier, ...values })
    .onConflictDoUpdate({
      target: [schema.alertsSent.userId, schema.alertsSent.kind, schema.alertsSent.refId, schema.alertsSent.tier],
      set: values,
    }).run();
}

// A retryable or unconfirmed last call still suppresses matching warnings
// via nextAttempt, but must not reset the earlier tier's retry budget.
function closesLowerRetries(state: typeof schema.alertsSent.$inferSelect.deliveryState): boolean {
  return state === 'delivered' || state === 'blocked' || state === 'exhausted';
}

function coverLowerTiers(ctx: Ctx, userId: string, key: CareAlertKey, now: number, finalize: boolean) {
  if (key.kind !== 'escape') return;
  const from = ESCAPE_TIERS.findIndex(t => t.tier === key.tier);
  for (const lower of ESCAPE_TIERS.slice(from + 1)) {
    const covered = { ...key, tier: lower.tier };
    const row = matchingRecord(ctx, userId, covered);
    // An uncertain lower tier may still have a send in flight on the old
    // worker. Keep its reservation so its exact acknowledgement can land.
    const cover = finalize ? row?.deliveryState === 'retryable' : !row;
    if (cover) writeRecord(ctx, userId, covered, 'covered', row?.attempts ?? 0, now);
  }
}

/** Reserve the whole DM before sending. On a crash the reservation remains uncertain. */
export function reserveCareDm(ctx: Ctx, userId: string, keys: CareAlertKey[], now: number) {
  return ctx.db.transaction(() => {
    const reserved = [];
    for (const key of keys) {
      const attempts = nextAttempt(ctx, userId, key, now);
      if (attempts === null) return null;
      reserved.push({ ...key, attempts });
    }
    for (const key of reserved) {
      writeRecord(ctx, userId, key, 'uncertain', key.attempts, now);
      coverLowerTiers(ctx, userId, key, now, false);
    }
    return reserved;
  }, { behavior: 'immediate' });
}

/** An older send may resolve after a newer alert for the same dinosaur or after a reset. */
export function finishCareDm(ctx: Ctx, userId: string, keys: Array<CareAlertKey & { attempts: number }>, now: number, outcome: CareDeliveryOutcome | 'muted', expectedPark?: string) {
  return ctx.db.transaction(() => {
    if (expectedPark !== undefined && parkControlKey(ctx, userId) !== expectedPark) return false;
    for (const key of keys) {
      let firedForMs = key.firedForMs;
      let deliveryState: typeof schema.alertsSent.$inferSelect.deliveryState =
        outcome === 'retryable' && key.attempts >= MAX_ATTEMPTS ? 'exhausted' : outcome;
      if (deliveryState === 'retryable' && key.kind === 'escape' && key.tier === 'heads_up') {
        // A last call may have finished first. Preserve the same retry
        // suppression whichever of the two acknowledgements arrives last.
        const urgent = matchingRecord(ctx, userId, { ...key, tier: 'last_call' });
        if (urgent && closesLowerRetries(urgent.deliveryState)) {
          deliveryState = 'covered';
          firedForMs = urgent.firedForMs;
        }
      }
      const updated = ctx.db.update(schema.alertsSent).set({ deliveryState, firedForMs, sentAt: ctx.now() }).where(and(
        keyWhere(userId, key.kind, key.refId, key.tier), eq(schema.alertsSent.firedForMs, key.firedForMs),
        eq(schema.alertsSent.sentAt, now), eq(schema.alertsSent.attempts, key.attempts), eq(schema.alertsSent.deliveryState, 'uncertain'),
      )).run();
      if (updated.changes && closesLowerRetries(deliveryState)) {
        coverLowerTiers(ctx, userId, key, now, true);
      }
    }
    return true;
  }, { behavior: 'immediate' });
}

/** Bound the table. A pruned row can only re-fire for an instant TTL-old, which the
 *  `escapeAt > now` and `pending > 0` conjuncts in alert-detect already exclude for
 *  `escape` and `season_end` — but NOT for `income_cap`. incomeCapAlertFor's `pending`
 *  is frozen the instant a park hits its cap (accruedIncome clamps the window at
 *  capAt), so an idle park's capAt never ages out on its own the way an escape instant
 *  or a season boundary does. Pruning that row would let alreadySent find nothing and
 *  re-send the identical DM every TTL, forever, for a player who never plays again —
 *  income_cap rows are therefore exempt from this sweep and retained indefinitely.
 *  The table cost is bounded regardless: (userId, kind, refId, tier) is unique, and
 *  income_cap always uses refId 0 and tier '', so this is at most one extra row per
 *  idle user. */
export function pruneAlertRecords(ctx: Ctx): void {
  ctx.db.delete(schema.alertsSent)
    .where(and(
      lt(schema.alertsSent.sentAt, ctx.now() - ALERT_RECORD_TTL_MS),
      ne(schema.alertsSent.kind, 'income_cap'),
    )).run();
}
