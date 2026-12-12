import { and, inArray, isNull, lte, eq } from 'drizzle-orm';
import { schema, type Db } from './db/index.js';
import { ACTIVITY_KINDS } from './activity-history.js';
import { logger } from './logger.js';

export type Timer = typeof schema.timers.$inferSelect;
type Handler = (t: Timer) => Promise<void>;

export class Scheduler {
  private handlers = new Map<string, Handler>();
  // ids of timers attempted this process but NOT completed (running or failed handler);
  // prevents tight in-process retry. Successes are removed since the handledAt query filter already excludes them.
  private attempted = new Set<number>();
  constructor(private db: Db) {}

  register(kind: string, handler: Handler): void { this.handlers.set(kind, handler); }

  enqueue(t: { kind: string; userId: string; refId: number; originGuildId: string | null; firesAt: number }): void {
    this.db.insert(schema.timers).values(t).run();
  }

  async tick(now: number): Promise<number> {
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
      if (!handler) continue;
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
        const details = ACTIVITY_KINDS.some(kind => kind === t.kind) ? {} : { err };
        logger.error({ ...details, timerId: t.id, kind: t.kind }, 'timer failed');
      }
    }
    return fired;
  }
}
