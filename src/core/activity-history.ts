import { and, desc, eq, gt, inArray, isNull, lte } from 'drizzle-orm';
import type { Ctx } from './context.js';
import { DAY_MS } from './clock.js';
import { schema } from './db/index.js';

export const ACTIVITY_KINDS = ['egg_hatch', 'expedition_return', 'breeding_ready'] as const;
export type ActivityKind = typeof ACTIVITY_KINDS[number];
export type ActivityOutcome = 'delivered' | 'blocked' | 'uncertain' | 'retryable' | 'obsolete' | 'expired';
export const HISTORY_TTL = 30 * DAY_MS;
const RETRY_DELAY = 15 * 60_000;
const records = schema.alertsSent;

export interface ActivityTimer {
  userId: string;
  refId: number;
  originGuildId: string | null;
}

function recordKey(t: ActivityTimer, kind: ActivityKind) {
  return and(eq(records.userId, t.userId), eq(records.kind, kind), eq(records.refId, t.refId), eq(records.tier, ''));
}

export function closeMissingRetry(ctx: Ctx, t: ActivityTimer, kind: ActivityKind): void {
  ctx.db.update(records).set({ deliveryState: 'obsolete', sentAt: ctx.now() })
    .where(and(recordKey(t, kind), eq(records.deliveryState, 'retryable'))).run();
}

// One row per owned activity, even if two timers were enqueued for it.
// An interrupted reservation stays uncertain and therefore cannot send again.
export async function recordActivityDelivery(
  ctx: Ctx, t: ActivityTimer, kind: ActivityKind,
  currentReadyAt: () => number | null | undefined, send: (readyAt: number) => Promise<ActivityOutcome>,
): Promise<void> {
  const key = recordKey(t, kind);
  const reservation = ctx.db.transaction(() => {
    const now = ctx.now();
    const readyAt = currentReadyAt();
    if (readyAt == null) { closeMissingRetry(ctx, t, kind); return; }
    if (now < readyAt) return;
    const prior = ctx.db.select().from(records).where(key).get();
    const expired = now - readyAt > DAY_MS;
    if (prior) {
      const wasSkipped = prior.deliveryState === 'obsolete' || prior.deliveryState === 'expired';
      const failed = prior.deliveryState === 'blocked' || prior.deliveryState === 'exhausted';
      const postponed = (wasSkipped && readyAt !== prior.firedForMs) || (failed && readyAt > prior.firedForMs);
      const retryPending = prior.deliveryState === 'retryable' && readyAt <= prior.firedForMs;
      if (!postponed && prior.deliveryState !== 'retryable') return;
      const retryAt = prior.sentAt + RETRY_DELAY;
      if (retryPending && !expired && now < retryAt) {
        // An admin fast-forward can move the scheduled retry before the safe delay.
        const timers = schema.timers;
        const pending = ctx.db.select({ id: timers.id }).from(timers).where(and(eq(timers.kind, kind),
          eq(timers.userId, t.userId), eq(timers.refId, t.refId), eq(timers.firesAt, retryAt), isNull(timers.handledAt))).get();
        if (!pending) ctx.scheduler.enqueue({ kind, firesAt: retryAt, refId: t.refId, userId: t.userId, originGuildId: t.originGuildId });
        return;
      }
    }
    const previousAttempts = prior?.attempts ?? 0;
    const attempts = previousAttempts + (expired ? 0 : 1);
    const deliveryState: ActivityOutcome = expired ? 'expired' : 'uncertain';
    const update = { firedForMs: readyAt, deliveryState, attempts, sentAt: now };
    ctx.db.insert(records).values({ userId: t.userId, refId: t.refId, kind, tier: '', ...update })
      .onConflictDoUpdate({ target: [records.userId, records.kind, records.refId, records.tier], set: update }).run();
    if (!expired) return { readyAt, attempts, started: now, isRetry: prior?.deliveryState === 'retryable' && readyAt <= prior.firedForMs };
  }, { behavior: 'immediate' });
  if (!reservation) return;
  const { readyAt } = reservation;
  const outcome = await send(readyAt);
  ctx.db.transaction(() => {
    const now = ctx.now();
    const retryAt = now + RETRY_DELAY;
    const definitiveFailure = outcome === 'obsolete' || outcome === 'blocked' || outcome === 'retryable';
    const current = definitiveFailure ? currentReadyAt() : null;
    const postponed = current != null && current > readyAt;
    const expired = current != null && now - current > DAY_MS;
    const retry = outcome === 'retryable' && !reservation.isRetry && current != null
      && !postponed && retryAt <= current + DAY_MS;
    let state: ActivityOutcome | 'exhausted' = outcome;
    if (definitiveFailure && (current == null || postponed)) state = 'obsolete';
    else if (expired) state = 'expired';
    else if (outcome === 'retryable' && !retry) state = 'exhausted';
    const result = ctx.db.update(records).set({
      deliveryState: state, sentAt: now,
    }).where(and(key, eq(records.deliveryState, 'uncertain'), eq(records.attempts, reservation.attempts),
      eq(records.sentAt, reservation.started), eq(records.firedForMs, readyAt))).run();
    if (!result.changes) return;
    // Another scheduler can consume the postponed timer while this reservation is
    // still uncertain. Once we know no send occurred, queue its new occurrence.
    if (retry || postponed) ctx.scheduler.enqueue({ kind, userId: t.userId, refId: t.refId, originGuildId: t.originGuildId, firesAt: postponed ? current : retryAt });
  }, { behavior: 'immediate' });
}

export function pruneActivityHistory(ctx: Ctx): void {
  ctx.db.delete(records).where(and(inArray(records.kind, ACTIVITY_KINDS), lte(records.sentAt, ctx.now() - HISTORY_TTL))).run();
}

export function activityHistory(ctx: Ctx, userId: string, page: number) {
  return ctx.db.select({ kind: records.kind, at: records.sentAt, outcome: records.deliveryState, attempts: records.attempts })
    .from(records).where(and(eq(records.userId, userId), inArray(records.kind, ACTIVITY_KINDS), gt(records.sentAt, ctx.now() - HISTORY_TTL)))
    .orderBy(desc(records.sentAt), records.kind, desc(records.refId)).limit(10).offset((page - 1) * 10).all();
}
