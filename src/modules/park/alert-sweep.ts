import { createHash } from 'node:crypto';
import { and, eq, isNull, ne } from 'drizzle-orm';
import { schema } from '../../core/db/index.js';
import { logger } from '../../core/logger.js';
import type { Ctx } from '../../core/context.js';
import type { Timer } from '../../core/scheduler.js';
import { type Sender, sendCareDm } from '../../core/notify.js';
import { toClockDinos } from './service.js';
import { escapeAlertsFor, incomeCapAlertFor, seasonEndAlertFor } from './alert-detect.js';
import { alreadySent, reserveCareDm, finishCareDm, pruneAlertRecords, type CareAlertKey } from './alert-record.js';
import { alertPayload } from './alert-embeds.js';
import { seasonView } from '../daily/season.js';

export const ALERT_TIMER = 'alert_sweep';
export const SWEEP_MS = 15 * 60_000;

// Not per-user, but Scheduler.enqueue requires a userId. '0' can never collide with a
// real Discord snowflake, which matters because adminReset deletes timers BY userId and
// adminFastForward shifts them BY userId (src/modules/admin/service.ts) — a colliding
// sentinel would let one player's reset kill alerts for every server.
const SENTINEL_USER = '0';

/** Seed the first timer. Idempotent: `timers` has NO unique index, so an unguarded
 *  boot-time enqueue accumulates duplicate rows and, with them, duplicate sweeps. */
export function armAlertSweep(ctx: Ctx): void {
  if (!ctx.config.modules.park) return;
  const pending = ctx.db.select().from(schema.timers)
    .where(and(eq(schema.timers.kind, ALERT_TIMER), isNull(schema.timers.handledAt))).all();
  if (pending.length > 0) return;
  ctx.scheduler.enqueue({
    kind: ALERT_TIMER, userId: SENTINEL_USER, refId: 0,
    originGuildId: null, firesAt: ctx.now() + SWEEP_MS,
  });
}

export function registerCareSweep(ctx: Ctx, sender: Sender): void {
  // A disabled process must leave any pending row available to an enabled process.
  if (ctx.config.modules.park) ctx.scheduler.register(ALERT_TIMER, alertSweepHandler(sender, ctx));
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

    // Known, accepted gap: this sits behind the `lots.length === 0` guard above, so a
    // player with season points but no park at all is never nudged here, even though
    // reaching an unlocked rung with zero lots is reachable in principle (60 shop
    // purchases alone clears rung 1) and they can still see it on /season. Not worth
    // restructuring the sweep to reach a player who never built a park.
    const seasonEnd = seasonEndAlertFor(seasonView(ctx, userId), now);
    // firedForMs is the season's END instant, not `now` — so however many sweeps run
    // inside the window, exactly one DM goes out per season.
    const season = seasonEnd && !alreadySent(ctx, userId, 'season_end', 0, '', seasonEnd.endsAt, now)
      ? seasonEnd : null;

    if (escapes.length === 0 && !income && !season) return null;

    const payload = alertPayload(userId, escapes, income, season, now, ctx.config.modules.hub);
    if (!payload) return null;

    const keys: CareAlertKey[] = escapes.map(e => ({
      kind: 'escape', refId: e.dinoId, tier: e.tier, firedForMs: e.escapeAt,
    }));
    if (income) keys.push({ kind: 'income_cap', refId: 0, tier: '', firedForMs: income.capAt });
    if (season) keys.push({ kind: 'season_end', refId: 0, tier: '', firedForMs: season.endsAt });
    const reserved = reserveCareDm(ctx, userId, keys, now);
    if (!reserved) return null;
    return { now, payload, reserved, parkInstance: user.parkInstance };
  }, { behavior: 'immediate' });
}

export function alertSweepHandler(sender: Sender, ctx: Ctx) {
  return async (t: Timer): Promise<void> => {
    if (!ctx.config.modules.park) return;
    const sweepStart = ctx.now();

    // Re-evaluate the live condition before reserving each player's private message.
    //
    // Guarded like the per-user work and the prune below: a thrown SELECT (SQLITE_BUSY is
    // realistic under contention) must not propagate. scheduler.ts:28 already added this
    // timer's id to `attempted` before the handler ran, and the due-snapshot filter
    // (scheduler.ts:25) excludes anything in `attempted` for the rest of the process — an
    // uncaught throw here would leave alerts dead until restart. Skipping this sweep's
    // fan-out and still reaching the re-arm below turns that into "one late sweep" instead.
    let targets: Array<typeof schema.users.$inferSelect> = [];
    try {
      targets = ctx.db.select().from(schema.users)
        .where(eq(schema.users.alertsEnabled, true)).all();
    } catch (err) {
      logger.error({ err }, 'alert sweep target query failed');
    }

    for (const u of targets) {
      // Individually caught, like world/broadcast.ts's fan-out: Scheduler.tick writes
      // handledAt only after the handler RESOLVES and parks a thrower in `attempted` for
      // the life of the process, so one bad user would otherwise abort the sweep AND
      // block the re-arm below. getSpecies throws on an unknown species id and
      // toClockDinos calls it per dino — that is the realistic thrower.
      try {
        const message = prepareCareMessage(ctx, u.discordId);
        if (!message) continue;
        const { now, payload, reserved } = message;
        // The SDK may retry the HTTP request. Reuse one Discord nonce throughout this attempt.
        const nonce = createHash('sha256').update(JSON.stringify([u.discordId, now, reserved])).digest('hex').slice(0, 24);
        const currentPark = () => ctx.db.select({ instance: schema.users.parkInstance, enabled: schema.users.alertsEnabled })
          .from(schema.users).where(eq(schema.users.discordId, u.discordId)).get();
        let mutedBeforeSend = false;
        const maySend = () => {
          const park = currentPark();
          if (park?.instance !== message.parkInstance) return false;
          if (!park.enabled) mutedBeforeSend = true;
          return park.enabled;
        };
        const outcome = await sendCareDm(sender, u.discordId, { ...payload, nonce, enforceNonce: true }, maySend);
        if (currentPark()?.instance === message.parkInstance) {
          finishCareDm(ctx, u.discordId, reserved, now, mutedBeforeSend ? 'muted' : outcome);
        }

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

    // Both of these are in their own try: world/broadcast.ts leaves its re-arm unguarded,
    // and here that is the difference between "one late sweep" and "alerts are dead until
    // the process restarts" — scheduler.ts parks a throwing handler in `attempted` behind
    // a single logger.error and never retries it this process.
    try { pruneAlertRecords(ctx); }
    catch (err) { logger.warn({ err }, 'alert record prune failed'); }

    try {
      // Re-arm LAST and unconditionally, but excluding this timer's own row. Without the
      // exclusion two processes racing the same due row both re-arm, leaving 2 pending;
      // next sweep each re-arms again, and growth is 2^n. With it, a duplicate pair
      // converges back to one on the next fire.
      const others = ctx.db.select().from(schema.timers)
        .where(and(eq(schema.timers.kind, ALERT_TIMER), isNull(schema.timers.handledAt),
                   ne(schema.timers.id, t.id))).all();
      if (others.length === 0) {
        ctx.scheduler.enqueue({
          kind: ALERT_TIMER, userId: SENTINEL_USER, refId: 0,
          originGuildId: null, firesAt: sweepStart + SWEEP_MS,
        });
      }
    } catch (err) { logger.error({ err }, 'alert sweep re-arm failed'); }
  };
}
