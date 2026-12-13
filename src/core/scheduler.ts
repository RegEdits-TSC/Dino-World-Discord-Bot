import { and, inArray, isNull, lte, eq } from 'drizzle-orm';
import { schema, type Db } from './db/index.js';
import { ACTIVITY_KINDS } from './activity-history.js';
import { logger } from './logger.js';

export type Timer = typeof schema.timers.$inferSelect;
type Handler = (t: Timer) => Promise<void>;

// Only recurring handlers that have not attempted a send may request another
// turn on the normal scheduler tick. Delivery and acknowledgement failures keep
// the existing conservative retry policy.
export class SuccessorUnavailable extends Error {}

export class Scheduler {
  private handlers = new Map<string, Handler>();
  private serial = new Set<string>();
  private running = new Set<string>();
  private tickNumber = 0;
  private failedSchedule = new Map<string, number>();
  // ids of timers attempted this process but NOT completed (running or failed handler);
  // prevents tight in-process retry. Successes are removed since the handledAt query filter already excludes them.
  private attempted = new Set<number>();
  constructor(private db: Db) {}

  register(kind: string, handler: Handler, options?: { serial?: boolean }): void {
    this.handlers.set(kind, handler);
    if (options?.serial) this.serial.add(kind);
    else this.serial.delete(kind);
  }

  enqueue(t: { kind: string; userId: string; refId: number; originGuildId: string | null; firesAt: number }): void {
    this.db.insert(schema.timers).values(t).run();
  }

  async tick(now: number): Promise<number> {
    const tick = ++this.tickNumber;
    const { timers } = schema;
    const isDue = and(isNull(timers.handledAt), lte(timers.firesAt, now));
    const due = this.db.select({ id: timers.id }).from(timers)
      .where(and(isDue, inArray(timers.kind, [...this.handlers.keys()])))
      .orderBy(timers.firesAt, timers.id).all();
    let fired = 0;
    for (const { id } of due) {
      if (this.attempted.has(id)) continue;
      // The previous handler yielded. Another tick or an operator may have
      // completed, removed or rescheduled this entry since the list was read.
      const t = this.db.select().from(timers).where(and(eq(timers.id, id), isDue)).get();
      if (!t) continue;
      const handler = this.handlers.get(t.kind);
      if (!handler || this.running.has(t.kind) || tick <= (this.failedSchedule.get(t.kind) ?? 0)) continue;
      // A large care sweep may still be sending when its successor becomes
      // due. Keep the successor pending and let unrelated timers run.
      const serial = this.serial.has(t.kind);
      if (serial) this.running.add(t.kind);
      this.attempted.add(id);
      try {
        await handler(t);
        // A future reschedule during delivery still needs a turn. A timer moved
        // earlier (admin fast-forward) is still due and must not run twice.
        this.db.update(timers).set({ handledAt: now })
          .where(and(eq(timers.id, id), isDue)).run();
        this.attempted.delete(t.id);
        fired++;
      } catch (err) {
        if (err instanceof SuccessorUnavailable) {
          // Suppress every already-started tick, including older snapshots
          // paused in another handler. A fresh tick can retry this kind.
          this.failedSchedule.set(t.kind, this.tickNumber);
          this.attempted.delete(id);
          logger.error({ timerId: id, kind: t.kind }, 'could not schedule successor, retrying next tick');
          continue;
        }
        const details = ACTIVITY_KINDS.some(kind => kind === t.kind) ? {} : { err };
        logger.error({ ...details, timerId: t.id, kind: t.kind }, 'timer failed');
      } finally {
        if (serial) this.running.delete(t.kind);
      }
    }
    return fired;
  }
}
