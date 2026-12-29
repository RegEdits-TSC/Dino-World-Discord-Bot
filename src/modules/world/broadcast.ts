import { createHash } from 'node:crypto';
import { and, eq, inArray, isNull, isNotNull, lt, or } from 'drizzle-orm';
import { schema } from '../../core/db/index.js';
import { logger } from '../../core/logger.js';
import type { Sender } from '../../core/notify.js';
import type { Ctx } from '../../core/context.js';
import { logTimerEvent, SuccessorUnavailable, type Timer } from '../../core/scheduler.js';
import { dayIndex } from '../../core/world.js';
import { DAY_MS } from '../../core/clock.js';
import { worldPayload } from './embeds.js';

export const WORLD_TIMER = 'world_broadcast';

// Timers are keyed by player. This global event uses an ID outside Discord's user ID space.
const SENTINEL_USER = '0';

function ensureTimer(ctx: Ctx, firesAt: number, timer?: Timer, current?: () => boolean): boolean {
  const timers = schema.timers;
  const boot = !timer;
  // An armed job needs no writer lock at boot. Recheck under the lock only
  // when a timer might be missing.
  if (boot && ctx.db.select({ id: timers.id }).from(timers)
    .where(and(eq(timers.kind, WORLD_TIMER), isNull(timers.handledAt))).limit(1).get()) return true;
  return ctx.db.transaction(() => {
    if (current && !current()) return false;
    // At boot an overdue timer can deliver today's news. During dispatch, ensure the
    // successor exists even when other overdue timers are still being handled.
    // If midnight passed while waiting for the writer, another timer may
    // already have delivered today's news and armed tomorrow. Queue a
    // catch-up only if neither is pending, then retire this stale dispatch.
    const now = ctx.now();
    const today = dayIndex(now) * DAY_MS;
    // A clock rollback during writer contention can make the active timer
    // its own apparent successor. Retry on a fresh tick instead.
    if (timer && (timer.firesAt > now || firesAt > today + DAY_MS)) throw new SuccessorUnavailable();
    const crossedMidnight = !boot && firesAt <= today;
    const pending = ctx.db.select({ id: timers.id }).from(timers).where(and(
      eq(timers.kind, WORLD_TIMER), isNull(timers.handledAt),
      boot ? undefined : crossedMidnight ? inArray(timers.firesAt, [today, today + DAY_MS]) : eq(timers.firesAt, firesAt),
    )).limit(1).get();
    if (!pending) ctx.scheduler.enqueue({
      kind: WORLD_TIMER, userId: SENTINEL_USER, refId: 0, originGuildId: null, firesAt: crossedMidnight ? today : firesAt,
    });
    return !crossedMidnight;
  }, { behavior: 'immediate' });
}

export function armWorldBroadcast(ctx: Ctx): void {
  if (ctx.config.modules.world) ensureTimer(ctx, (dayIndex(ctx.now()) + 1) * DAY_MS);
}

export function registerWorldBroadcast(ctx: Ctx, sender: Sender): void {
  if (ctx.config.modules.world) ctx.scheduler.register(WORLD_TIMER, worldBroadcastHandler(sender, ctx), { recurring: 'timer' });
}

export function worldBroadcastHandler(sender: Sender, ctx: Ctx) {
  return async (timer: Timer, current?: () => boolean): Promise<void> => {
    const now = ctx.now();
    // A backward clock step after due selection can make this very timer
    // look like tomorrow's successor. Keep it pending until it is due.
    if (timer.firesAt > now) throw new SuccessorUnavailable();
    const day = dayIndex(now);
    try { if (!ensureTimer(ctx, (day + 1) * DAY_MS, timer, current)) return; }
    catch { throw new SuccessorUnavailable(); }
    const guild = schema.guildSettings;
    const targets = ctx.db.select({ id: guild.guildId, channel: guild.notifyChannelId }).from(guild)
      .where(and(eq(guild.worldBroadcast, true), isNotNull(guild.notifyChannelId))).all();

    for (const target of targets) {
      if (dayIndex(ctx.now()) !== day) break;
      const channel = target.channel;
      if (!channel) continue;
      try {
        // The write claims the day and rechecks the current opt-in and channel. A crash
        // or unknown Discord outcome leaves the claim intact. Other servers have independent claims.
        const reserved = ctx.db.transaction(() => {
          if (current && !current()) return;
          return ctx.db.update(guild).set({ worldNewsAttemptDay: day }).where(and(
            eq(guild.guildId, target.id), eq(guild.worldBroadcast, true), eq(guild.notifyChannelId, channel),
            or(isNull(guild.worldNewsAttemptDay), lt(guild.worldNewsAttemptDay, day)),
          )).run();
        }, { behavior: 'immediate' });
        if (!reserved) return;
        if (!reserved.changes) continue;
        const nonce = createHash('sha256').update(`world-news:${target.id}:${day}`).digest('hex').slice(0, 24);
        const maySend = () => dayIndex(ctx.now()) === day && !!ctx.db.select({ id: guild.guildId }).from(guild)
          .where(and(eq(guild.guildId, target.id), eq(guild.notifyChannelId, channel), eq(guild.worldBroadcast, true),
            eq(guild.worldNewsAttemptDay, day))).get();
        await sender.channelSend(channel, { ...worldPayload(now), nonce, enforceNonce: true }, target.id, maySend);
      } catch {
        logTimerEvent(() => logger.warn({ guildId: target.id }, 'world broadcast attempt failed'));
      }
    }
  };
}
