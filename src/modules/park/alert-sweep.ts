import { createHash } from 'node:crypto';
import { and, eq, gt, isNull, ne } from 'drizzle-orm';
import { schema } from '../../core/db/index.js';
import { logger } from '../../core/logger.js';
import type { Ctx } from '../../core/context.js';
import { SuccessorUnavailable, type Timer } from '../../core/scheduler.js';
import { type Sender, sendCareDm } from '../../core/notify.js';
import { toClockDinos } from './service.js';
import { escapeAlertsFor, incomeCapAlertFor, seasonEndAlertFor } from './alert-detect.js';
import { alreadySent, reserveCareDm, finishCareDm, pruneAlertRecords, type CareAlertKey } from './alert-record.js';
import { parkControlKey } from './control-key.js';
import { alertPayload } from './alert-embeds.js';
import { hasNewerSeason } from '../daily/keeper.js';
import { seasonView } from '../daily/season.js';

export const ALERT_TIMER = 'alert_sweep';
export const SWEEP_MS = 15 * 60_000;

// Not per-user, but Scheduler.enqueue requires a userId. '0' can never collide with a
// real Discord snowflake, which matters because adminReset deletes timers BY userId and
// adminFastForward shifts them BY userId (src/modules/admin/service.ts) — a colliding
// sentinel would let one player's reset kill alerts for every server.
const SENTINEL_USER = '0';

// Boot preserves an overdue timer. During a sweep only a *future* row
// counts as the successor, even if several old rows are being handled.
function ensureSweep(ctx: Ctx, now: number, currentId?: number): void {
  const timers = schema.timers;
  // An armed job needs no writer lock at boot. Recheck under the lock only
  // when a timer might be missing.
  if (currentId === undefined && ctx.db.select({ id: timers.id }).from(timers)
    .where(and(eq(timers.kind, ALERT_TIMER), isNull(timers.handledAt))).limit(1).get()) return;
  ctx.db.transaction(() => {
    const pending = ctx.db.select({ id: timers.id }).from(timers).where(and(
      eq(timers.kind, ALERT_TIMER), isNull(timers.handledAt), currentId === undefined ? undefined : and(ne(timers.id, currentId), gt(timers.firesAt, now)),
    )).limit(1).get();
    if (!pending) ctx.scheduler.enqueue({
      kind: ALERT_TIMER, userId: SENTINEL_USER, refId: 0,
      originGuildId: null, firesAt: now + SWEEP_MS,
    });
  }, { behavior: 'immediate' });
}

export function armAlertSweep(ctx: Ctx): void {
  if (ctx.config.modules.park) ensureSweep(ctx, ctx.now());
}

export function registerCareSweep(ctx: Ctx, sender: Sender): void {
  // A disabled process must leave any pending row available to an enabled process.
  if (ctx.config.modules.park) ctx.scheduler.register(ALERT_TIMER, alertSweepHandler(sender, ctx), { serial: true });
}

function availableSeasonReminder(context: Ctx, userId: string) {
  const claimCommand: '/hub' | '/season' | null = context.config.modules.daily ? '/season' : context.config.modules.hub ? '/hub' : null;
  if (!claimCommand) return null;
  const now = context.now();
  const ctx = { ...context, now: () => now };
  const view = seasonView(ctx, userId);
  const alert = seasonEndAlertFor(view, now);
  if (!alert || !view || hasNewerSeason(ctx, userId, view.index)) return null;
  return { ...alert, claimCommand } as const;
}

function prepareCareMessage(ctx: Ctx, userId: string) {
  // Select the condition and reserve it under the same SQLite writer lock.
  // Release the lock before starting any network operation.
  return ctx.db.transaction(() => {
    const now = ctx.now();
    const { clockDinos, lots, user, dinos } = toClockDinos(ctx, userId);
    if (!user?.alertsEnabled || lots.length === 0) return null;

    const escapes = escapeAlertsFor(clockDinos, dinos, now)
      .filter((e) => !alreadySent(ctx, userId, 'escape', e.dinoId, e.tier, e.escapeAt, now));

    const cap = incomeCapAlertFor({ clockDinos, lots, user }, now);
    const income = cap && !alreadySent(ctx, userId, 'income_cap', 0, '', cap.capAt, now)
      ? cap : null;

    // The sweep skips parks with zero lots. They can still claim through an enabled route.
    const seasonEnd = availableSeasonReminder(ctx, userId);
    // firedForMs is the season's END instant, not `now` — so however many sweeps run
    // inside the window, exactly one DM goes out per season.
    const season = seasonEnd && !alreadySent(ctx, userId, 'season_end', 0, '', seasonEnd.endsAt, now)
      ? seasonEnd : null;

    if (escapes.length === 0 && !income && !season) return null;

    const payload = alertPayload(userId, escapes, income, season, now, ctx.config.modules.hub, parkControlKey(ctx, userId)!);
    if (!payload) return null;

    const keys: CareAlertKey[] = escapes.map(e => ({
      kind: 'escape', refId: e.dinoId, tier: e.tier, firedForMs: e.escapeAt,
    }));
    if (income) keys.push({ kind: 'income_cap', refId: 0, tier: '', firedForMs: income.capAt });
    if (season) keys.push({ kind: 'season_end', refId: 0, tier: '', firedForMs: season.endsAt });
    const reserved = reserveCareDm(ctx, userId, keys, now);
    if (!reserved) return null;
    return { now, payload, reserved, season, parkInstance: user.parkInstance };
  }, { behavior: 'immediate' });
}

async function sendCurrentCare(ctx: Ctx, sender: Sender, userId: string): Promise<boolean> {
  // If a season reward disappears while opening the DM, rebuild a mixed alert
  // once so a still-urgent care condition can be delivered on this sweep.
  for (let pass = 0; pass < 2; pass++) {
    const message = prepareCareMessage(ctx, userId);
    if (!message) return false;
    const { now, payload, reserved, season } = message;
    const nonce = createHash('sha256').update(JSON.stringify([userId, now, reserved])).digest('hex').slice(0, 24);
    const currentPark = () => ctx.db.select({ instance: schema.users.parkInstance, enabled: schema.users.alertsEnabled })
      .from(schema.users).where(eq(schema.users.discordId, userId)).get();
    let mutedBeforeSend = false;
    let seasonChanged = false;
    const maySend = () => {
      const park = currentPark();
      if (park?.instance !== message.parkInstance) return false;
      if (!park.enabled) { mutedBeforeSend = true; return false; }
      if (season) {
        const live = availableSeasonReminder(ctx, userId);
        seasonChanged = !live || live.endsAt !== season.endsAt || live.claimCommand !== season.claimCommand;
      }
      return !seasonChanged;
    };
    const outcome = await sendCareDm(sender, userId, { ...payload, nonce, enforceNonce: true }, maySend);
    if (currentPark()?.instance !== message.parkInstance) return true;
    finishCareDm(ctx, userId, reserved, now, mutedBeforeSend ? 'muted' : outcome);
    if (outcome !== 'obsolete' || !seasonChanged || reserved.length === 1) return true;
  }
  return true;
}

export function alertSweepHandler(sender: Sender, ctx: Ctx) {
  return async (t: Timer): Promise<void> => {
    if (!ctx.config.modules.park) return;
    const sweepStart = ctx.now();

    // Ensure the next check before any sends. A failed scheduling write is
    // safe to retry because no player or delivery record has been touched.
    try { ensureSweep(ctx, sweepStart, t.id); }
    catch { throw new SuccessorUnavailable(); }

    let targets: Array<typeof schema.users.$inferSelect> = [];
    try {
      targets = ctx.db.select().from(schema.users)
        .where(eq(schema.users.alertsEnabled, true)).all();
    } catch (err) {
      logger.error({ err }, 'alert sweep target query failed');
    }

    for (const u of targets) {
      // One bad species or player record must not abort the rest of the sweep.
      try {
        if (!await sendCurrentCare(ctx, sender, u.discordId)) continue;

        // Throttle only AFTER the send is fully recorded, never before the first send and
        // never for a skipped user (the `continue`s above never reach this line). This
        // exists for the first sweep after a fresh deploy: alerts_enabled defaults to true
        // for every pre-existing row, and essentially every idle player satisfies the
        // income-cap predicate by then, so an unbounded fan-out would fire a serial burst of
        // DMs — each potentially opening a new DM channel — which is exactly what Discord
        // rate-limits hardest. In steady state very few users trip either predicate per
        // sweep, so this rarely adds meaningful wall-clock time. Left unconditional even
        // after the loop's last actual send (a harmless trailing 250ms) rather than tracking
        // "will any later target also send", which isn't knowable without processing them.
        await ctx.sleep(250);
      } catch (err) {
        logger.warn({ err, userId: u.discordId }, 'alert sweep failed for user');
      }
    }

    try { pruneAlertRecords(ctx); }
    catch (err) { logger.warn({ err }, 'alert record prune failed'); }
  };
}
