import { and, inArray, isNull, lte, eq } from 'drizzle-orm';
import { schema, type Db } from './db/index.js';
import { ACTIVITY_KINDS } from './activity-history.js';
import { RecurringRuns, type RecurringScope } from './recurring-runs.js';
import { logger } from './logger.js';

export type Timer = typeof schema.timers.$inferSelect;
type Handler = (t: Timer, current?: () => boolean) => Promise<void>;
const STALL_MS = 5 * 60_000;

// Only recurring handlers that have not attempted a send may request another
// turn on the normal scheduler tick. Delivery and acknowledgement failures keep
// the existing conservative retry policy.
export class SuccessorUnavailable extends Error {}

function ownershipWarning(message: string, kind?: string): void {
  try { logger.warn({ kind }, message); }
  catch { /* Keep unrelated timers moving if the log sink fails too. */ }
}

export class Scheduler {
  private handlers = new Map<string, Handler>();
  private recurring = new Map<string, RecurringScope>();
  private runs: RecurringRuns;
  private tickNumber = 0;
  private lastScanAt = -Infinity;
  private pending = new Map<number, number>();
  private warned = new Set<string>();
  private failedSchedule = new Map<string, number>();
  // Suppress one-shot work in flight and failed handlers in this process.
  // Recurring work in flight is guarded by its database run ID instead.
  private attempted = new Set<number>();
  constructor(private db: Db) { this.runs = new RecurringRuns(db); }

  register(kind: string, handler: Handler, options?: { recurring?: RecurringScope }): void {
    this.handlers.set(kind, handler);
    if (options?.recurring) this.recurring.set(kind, options.recurring);
    else this.recurring.delete(kind);
  }

  enqueue(t: { kind: string; userId: string; refId: number; originGuildId: string | null; firesAt: number }): void {
    this.db.insert(schema.timers).values(t).run();
  }

  // Observe only the enabled, due rows from the current scan. No extra timer,
  // database query or delivery attempt. An older tick can resume after an
  // await, so update this state once, before dispatching any handlers.
  private observeBacklog(now: number, elapsedMs: number, due: Pick<Timer, 'id' | 'kind' | 'firesAt'>[]): void {
    const pending = new Map<number, number>();
    const delayed = new Map<string, { stalled: number; oldestMs: number }>();
    for (const { id, kind, firesAt } of due) {
      // Exclude downtime and time spent waiting for a future reschedule.
      // Moving an already overdue deadline within the past is still one incident.
      const previous = firesAt <= this.lastScanAt ? this.pending.get(id) : undefined;
      const since = previous ?? elapsedMs;
      pending.set(id, since);
      const age = Math.floor(elapsedMs - since);
      if (age < STALL_MS) continue;
      const group = delayed.get(kind) ?? { stalled: 0, oldestMs: 0 };
      group.stalled++;
      group.oldestMs = Math.max(group.oldestMs, age);
      delayed.set(kind, group);
    }
    this.lastScanAt = now;
    this.pending = pending;
    for (const [kind, counts] of delayed) {
      if (this.warned.has(kind)) continue;
      try { logger.warn({ kind, ...counts }, 'reminder timers stalled'); }
      catch { /* A broken log sink must not prevent dispatch. */ }
    }
    for (const kind of this.warned) {
      if (delayed.has(kind)) continue;
      try { logger.info({ kind }, 'reminder backlog cleared'); }
      catch { /* Do not retry a failed log through the same sink. */ }
    }
    this.warned = new Set(delayed.keys());
  }

  // Wall time selects eligible game events. A monotonic clock measures the delay.
  async tick(now: number, elapsedMs?: number): Promise<number> {
    const tick = ++this.tickNumber;
    const { timers } = schema;
    const isDue = and(isNull(timers.handledAt), lte(timers.firesAt, now));
    const due = this.db.select({ id: timers.id, kind: timers.kind, firesAt: timers.firesAt }).from(timers)
      .where(and(isDue, inArray(timers.kind, [...this.handlers.keys()])))
      .orderBy(timers.firesAt, timers.id).all();
    this.observeBacklog(now, elapsedMs ?? performance.now(), due);
    let sampledAt: number | undefined;
    try { sampledAt = this.runs.tick(due.some(t => this.recurring.has(t.kind)), elapsedMs); }
    catch { ownershipWarning('could not renew recurring timer ownership'); }
    let fired = 0;
    for (const { id } of due) {
      if (this.attempted.has(id)) continue;
      // The previous handler yielded. Another tick or an operator may have
      // completed, removed or rescheduled this entry since the list was read.
      const t = this.db.select().from(timers).where(and(eq(timers.id, id), isDue)).get();
      if (!t) continue;
      const handler = this.handlers.get(t.kind);
      if (!handler || tick <= (this.failedSchedule.get(t.kind) ?? 0)) continue;
      // A large care sweep may still be sending when its successor becomes
      // due. Keep the successor pending and let unrelated timers run.
      const scope = this.recurring.get(t.kind);
      const serial = scope === 'kind';
      let run: ReturnType<RecurringRuns['claim']>;
      if (scope) {
        if (sampledAt === undefined) continue;
        try {
          run = this.runs.claim(serial ? t.kind : `${t.kind}:${id}`, id, now, sampledAt);
        } catch {
          ownershipWarning('could not reserve recurring timer, retrying next tick', t.kind);
        }
        if (!run) continue;
      } else {
        this.attempted.add(id);
      }
      try {
        if (run) await handler(run.timer, run.current);
        else await handler(t);
        // A future reschedule during delivery still needs a turn. A timer moved
        // earlier (admin fast-forward) is still due and must not run twice.
        const complete = () => this.db.update(timers).set({ handledAt: now })
          .where(and(eq(timers.id, id), isDue)).run();
        if (run) {
          if (!run.finish(complete)) continue;
        } else {
          complete();
          this.attempted.delete(t.id);
        }
        fired++;
      } catch (err) {
        if (run) {
          try {
            if (!run.finish()) continue; // A replacement owns the timer now.
          } catch {
            ownershipWarning('could not release recurring timer ownership', t.kind);
          }
        }
        if (err instanceof SuccessorUnavailable) {
          // Suppress every already-started tick, including older snapshots
          // paused in another handler. A fresh tick can retry this kind.
          this.failedSchedule.set(t.kind, this.tickNumber);
          this.attempted.delete(id);
          try { logger.error({ timerId: id, kind: t.kind }, 'could not schedule successor, retrying next tick'); }
          catch { /* The retry is already scheduled. */ }
          continue;
        }
        this.attempted.add(id);
        const details = ACTIVITY_KINDS.some(kind => kind === t.kind) ? {} : { err };
        try { logger.error({ ...details, timerId: t.id, kind: t.kind }, 'timer failed'); }
        catch { /* A failed log sink must not starve the remaining timers. */ }
      }
    }
    return fired;
  }
}
