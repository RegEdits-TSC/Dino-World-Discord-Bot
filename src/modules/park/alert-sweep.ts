import { createHash } from 'node:crypto';
import { and, eq, gt, isNull, ne } from 'drizzle-orm';
import { isSqliteBusy, schema } from '../../core/db/index.js';
import { logger } from '../../core/logger.js';
import type { Ctx } from '../../core/context.js';
import { logTimerEvent, SuccessorUnavailable, type Timer } from '../../core/scheduler.js';
import { type Sender, sendCareDm } from '../../core/notify.js';
import { toClockDinos } from './service.js';
import { escapeAlertsFor, incomeCapAlertFor, seasonEndAlertFor } from './alert-detect.js';
import { alertAccountKey, alreadySent, reserveCareDm, finishCareDm, pruneAlertRecords, type CareAlertKey } from './alert-record.js';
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
function ensureSweep(ctx: Ctx, now: number, currentId?: number, current?: () => boolean): boolean {
  const timers = schema.timers;
  // An armed job needs no writer lock at boot. Recheck under the lock only
  // when a timer might be missing.
  if (currentId === undefined && ctx.db.select({ id: timers.id }).from(timers)
    .where(and(eq(timers.kind, ALERT_TIMER), isNull(timers.handledAt))).limit(1).get()) return true;
  return ctx.db.transaction(() => {
    if (current && !current()) return false;
    const pending = ctx.db.select({ id: timers.id }).from(timers).where(and(
      eq(timers.kind, ALERT_TIMER), isNull(timers.handledAt), currentId === undefined ? undefined : and(ne(timers.id, currentId), gt(timers.firesAt, now)),
    )).limit(1).get();
    if (!pending) ctx.scheduler.enqueue({
      kind: ALERT_TIMER, userId: SENTINEL_USER, refId: 0,
      originGuildId: null, firesAt: now + SWEEP_MS,
    });
    return true;
  }, { behavior: 'immediate' });
}

export function armAlertSweep(ctx: Ctx): void {
  if (ctx.config.modules.park) ensureSweep(ctx, ctx.now());
}

export function registerCareSweep(ctx: Ctx, sender: Sender): void {
  // A disabled process must leave any pending row available to an enabled process.
  if (ctx.config.modules.park) ctx.scheduler.register(ALERT_TIMER, alertSweepHandler(sender, ctx), { recurring: 'kind' });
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

function prepareCareMessage(ctx: Ctx, userId: string, includeSeason: boolean, current?: () => boolean) {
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
    const seasonEnd = includeSeason ? availableSeasonReminder(ctx, userId) : null;
    // firedForMs is the season's END instant, not `now` — so however many sweeps run
    // inside the window, exactly one DM goes out per season.
    const season = seasonEnd && !alreadySent(ctx, userId, 'season_end', 0, '', seasonEnd.endsAt, now)
      ? seasonEnd : null;

    if (escapes.length === 0 && !income && !season) return null;

    const park = parkControlKey(ctx, userId)!;
    const account = alertAccountKey(userId, user.parkInstance);
    const payload = alertPayload(userId, escapes, income, season, now, ctx.config.modules.hub, park, account);
    if (!payload) return null;

    const keys: CareAlertKey[] = escapes.map(e => ({
      kind: 'escape', refId: e.dinoId, tier: e.tier, firedForMs: e.escapeAt,
    }));
    if (income) keys.push({ kind: 'income_cap', refId: 0, tier: '', firedForMs: income.capAt });
    if (season) keys.push({ kind: 'season_end', refId: 0, tier: '', firedForMs: season.endsAt });
    if (current && !current()) return null;
    const reserved = reserveCareDm(ctx, userId, keys, now);
    if (!reserved) return null;
    return { now, payload, reserved, season, park };
  }, { behavior: 'immediate' });
}

async function sendCurrentCare(ctx: Ctx, sender: Sender, userId: string, pendingResults: Set<() => boolean>, current?: () => boolean): Promise<boolean> {
  // Refresh a changing season once. If it changes again, give urgent care
  // warnings their own message before the next sweep.
  for (let pass = 0; pass < 3; pass++) {
    const message = prepareCareMessage(ctx, userId, pass < 2, current);
    if (!message) return false;
    const { now, payload, reserved, season, park } = message;
    const nonce = createHash('sha256').update(JSON.stringify([userId, message.park, now, reserved])).digest('hex').slice(0, 24);
    let mutedBeforeSend = false;
    let seasonChanged = false;
    const maySend = () => ctx.db.transaction(() => {
      if (parkControlKey(ctx, userId) !== message.park) return false;
      const user = ctx.db.select({ enabled: schema.users.alertsEnabled }).from(schema.users).where(eq(schema.users.discordId, userId)).get();
      if (!user?.enabled) { mutedBeforeSend = true; return false; }
      if (season) {
        const live = availableSeasonReminder(ctx, userId);
        seasonChanged = !live || live.endsAt !== season.endsAt || live.claimCommand !== season.claimCommand || live.unclaimed !== season.unclaimed;
      }
      return !seasonChanged;
    }, { behavior: 'immediate' });
    const outcome = await sendCareDm(sender, userId, { ...payload, nonce, enforceNonce: true }, maySend);
    const finishedAt = ctx.now();
    const finish = () => finishCareDm({ ...ctx, now: () => finishedAt }, userId, reserved, now, mutedBeforeSend ? 'muted' : outcome, park);
    try { if (!finish()) return true; }
    catch (error) {
      if (!isSqliteBusy(error)) throw error;
      // Persist only this known result when SQLite recovers. A process restart
      // leaves the original uncertain reservation in place.
      pendingResults.add(finish);
      logTimerEvent(() => logger.warn('database busy while recording a care alert result'));
      return true;
    }
    if (outcome !== 'obsolete' || !seasonChanged) return true;
  }
  return true;
}

export function alertSweepHandler(sender: Sender, ctx: Ctx) {
  const pendingResults = new Set<() => boolean>();
  return async (t: Timer, current?: () => boolean): Promise<void> => {
    if (!ctx.config.modules.park) return;
    const sweepStart = ctx.now();

    // Ensure the next check before any sends. A failed scheduling write is
    // safe to retry because no player or delivery record has been touched.
    try { if (!ensureSweep(ctx, sweepStart, t.id, current)) return; }
    catch { throw new SuccessorUnavailable(); }

    for (const finish of pendingResults) {
      try { finish(); pendingResults.delete(finish); }
      catch (error) {
        if (isSqliteBusy(error)) {
          logTimerEvent(() => logger.warn('database still busy while recording a care alert result'));
          continue;
        }
        pendingResults.delete(finish);
        logTimerEvent(() => logger.warn('could not finalize a care alert result; its reservation still prevents duplicates'));
      }
    }

    let targets: Array<typeof schema.users.$inferSelect> = [];
    try {
      targets = ctx.db.select().from(schema.users)
        .where(eq(schema.users.alertsEnabled, true)).all();
    } catch (err) {
      logTimerEvent(() => logger.error({ err }, 'alert sweep target query failed'));
    }

    for (const u of targets) {
      // One bad species or player record must not abort the rest of the sweep.
      try {
        if (current && !current()) return;
        if (!await sendCurrentCare(ctx, sender, u.discordId, pendingResults, current)) continue;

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
        logTimerEvent(() => logger.warn({ err, userId: u.discordId }, 'alert sweep failed for user'));
      }
    }

    try { pruneAlertRecords(ctx); }
    catch (err) { logTimerEvent(() => logger.warn({ err }, 'alert record prune failed')); }
  };
}
