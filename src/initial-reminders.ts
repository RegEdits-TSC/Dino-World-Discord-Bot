import Database from 'better-sqlite3';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import type { Ctx } from './core/context.js';
import { logger } from './core/logger.js';
import { ALERT_TIMER, armAlertSweep } from './modules/park/alert-sweep.js';
import { WORLD_TIMER, armWorldBroadcast } from './modules/world/broadcast.js';

// Startup only. Once a job is armed, its handler owns all future successors.
export function initialReminderSetup(ctx: Ctx): () => void {
  // Retrying the first insert must preserve its original due time. An overdue
  // bulletin or care sweep will run through its normal handler at the next tick.
  const readyAt = ctx.now();
  const initial = { ...ctx, now: () => readyAt };
  const pending = new Map<string, (ctx: Ctx) => void>();
  if (ctx.config.modules.world) pending.set(WORLD_TIMER, armWorldBroadcast);
  if (ctx.config.modules.park) pending.set(ALERT_TIMER, armAlertSweep);
  const delayed = new Set<string>();
  return () => {
    if (!pending.size) return;
    // On this synchronous connection, waiting for another writer also stalls
    // unrelated Discord interactions. Only these startup probes should fail fast.
    const db = ctx.db.$client;
    const previousTimeout = db.pragma('busy_timeout', { simple: true }) as number;
    db.pragma('busy_timeout = 0');
    try {
      for (const [kind, arm] of pending) {
        try {
          arm(initial);
        } catch (error) {
          const cause = error instanceof DrizzleQueryError ? error.cause : error;
          if (!(cause instanceof Database.SqliteError) || !/^SQLITE_(BUSY|LOCKED)(_|$)/.test(cause.code)) throw error;
          if (!delayed.has(kind)) {
            delayed.add(kind);
            logger.warn({ kind }, 'initial reminder timer delayed by database lock');
          }
          continue;
        }
        pending.delete(kind);
        if (delayed.delete(kind)) logger.info({ kind }, 'initial reminder timer recovered');
      }
    } finally {
      db.pragma(`busy_timeout = ${previousTimeout}`);
    }
  };
}
