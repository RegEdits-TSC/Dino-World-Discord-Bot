import { and, eq, inArray, isNull, lte, sql } from 'drizzle-orm';
import { schema, type Db } from './db/index.js';

const { timerRuns, timers } = schema;
const TAKEOVER_MS = 90_000;

export type RecurringScope = 'timer' | 'kind';

// Observe the same owner and heartbeat for three scheduler intervals before
// taking over. Wall time can jump in either direction, including on restore.
// Only a contender's own monotonic elapsed time measures the silence.
export class RecurringRuns {
  private active = new Set<number>();
  private pendingRelease = new Set<number>();
  private observed = new Map<string, { id: number; heartbeat: number; since: number }>();

  constructor(private db: Db) {}

  tick(hasRecurring: boolean, elapsedMs?: number): number | undefined {
    if (this.active.size) {
      this.db.update(timerRuns).set({ heartbeat: sql`${timerRuns.heartbeat} + 1` })
        .where(inArray(timerRuns.id, [...this.active])).run();
    }
    // A blocked writer may also have blocked cleanup. Retry only our own
    // finished run IDs, never the slot a different worker may now own.
    if (this.pendingRelease.size) {
      this.db.delete(timerRuns).where(inArray(timerRuns.id, [...this.pendingRelease])).run();
      this.pendingRelease.clear();
    }
    // Sample before the first await. A delayed tick must never backdate its
    // first observation of a worker that started while that tick was waiting.
    const previous = this.observed;
    this.observed = new Map();
    if (!hasRecurring) return;
    const rows = this.db.select().from(timerRuns).all();
    // A busy database or a slow log sink can consume part of a tick.
    const elapsed = elapsedMs ?? performance.now();
    for (const { slot, id, heartbeat } of rows) {
      const seen = previous.get(slot);
      this.observed.set(slot, seen?.id === id && seen.heartbeat === heartbeat
        ? seen : { id, heartbeat, since: elapsed });
    }
    return elapsed;
  }

  claim(slot: string, timerId: number, now: number, elapsed: number) {
    // A previous invocation can still be awaiting a send after a takeover.
    // Only the exact run ID in SQLite is authoritative, even on this worker.
    const known = this.observed.get(slot);
    if (known && this.active.has(known.id)) return;
    const run = this.db.transaction(() => {
      const timer = this.db.select().from(timers).where(and(
        eq(timers.id, timerId), isNull(timers.handledAt), lte(timers.firesAt, now),
      )).get();
      if (!timer) return;
      const existing = this.db.select().from(timerRuns).where(eq(timerRuns.slot, slot)).get();
      if (existing) {
        const seen = this.observed.get(slot);
        if (!seen || seen.id !== existing.id || seen.heartbeat !== existing.heartbeat) return;
        if (elapsed - seen.since < TAKEOVER_MS) return;
        this.db.delete(timerRuns).where(eq(timerRuns.id, existing.id)).run();
      }
      this.observed.delete(slot);
      const { id } = this.db.insert(timerRuns).values({ timerId, slot }).returning({ id: timerRuns.id }).get();
      return { id, timer };
    }, { behavior: 'immediate' });
    if (!run) return;
    this.active.add(run.id);
    const match = eq(timerRuns.id, run.id);
    return {
      timer: run.timer,
      // Check under the same writer lock as each new delivery reservation.
      current: () => !!this.db.select({ id: timerRuns.id }).from(timerRuns).where(match).get(),
      finish: (complete?: () => void) => {
        this.active.delete(run.id);
        this.pendingRelease.add(run.id);
        const owned = this.db.transaction(() => {
          if (!this.db.delete(timerRuns).where(match).run().changes) return false;
          complete?.();
          return true;
        }, { behavior: 'immediate' });
        this.pendingRelease.delete(run.id);
        return owned;
      },
    };
  }
}
