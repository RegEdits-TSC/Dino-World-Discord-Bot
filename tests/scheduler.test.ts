import { afterEach, describe, it, expect, vi } from 'vitest';
import { logger } from '../src/core/logger.js';
import { Scheduler, SuccessorUnavailable } from '../src/core/scheduler.js';
import { schema } from '../src/core/db/index.js';
import { makeCtx } from './harness.js';

describe('stalled reminder reporting', () => {
  const fiveMinutes = 300_000;
  const enqueue = (s: Scheduler, kind: string, refId: number, firesAt = 0) =>
    s.enqueue({ kind, userId: 'private-user', refId, originGuildId: 'private-server', firesAt });

  afterEach(() => { vi.restoreAllMocks(); });

  it('counts overdue rows by kind once per incident, without reporting downtime or disabled reminders', async () => {
    const { db, scheduler: s } = makeCtx();
    const warn = vi.spyOn(logger, 'warn');
    const recovered = vi.spyOn(logger, 'info');
    const start = 86_400_000;
    const failed = vi.fn(async () => { throw new Error('private failure'); });
    s.register('egg_hatch', failed);
    s.register('breeding_ready', failed);
    enqueue(s, 'egg_hatch', 1);
    enqueue(s, 'egg_hatch', 2);
    enqueue(s, 'disabled', 3);
    enqueue(s, 'breeding_ready', 4, start + 1);
    await s.tick(start, start);
    await s.tick(start + fiveMinutes - 1, start + fiveMinutes - 1);
    expect(warn).not.toHaveBeenCalled();
    await s.tick(start + fiveMinutes, start + fiveMinutes);
    expect(warn.mock.calls).toEqual([
      [{ kind: 'egg_hatch', stalled: 2, oldestMs: fiveMinutes }, 'reminder timers stalled'],
    ]);
    await s.tick(start + fiveMinutes + 1, start + fiveMinutes + 1);
    await s.tick(start + 10 * fiveMinutes, start + 10 * fiveMinutes);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenLastCalledWith(
      { kind: 'breeding_ready', stalled: 1, oldestMs: 9 * fiveMinutes + 1 }, 'reminder timers stalled');
    expect(failed).toHaveBeenCalledTimes(3);
    expect(recovered).not.toHaveBeenCalled();

    db.$client.exec("DELETE FROM timers WHERE kind = 'egg_hatch'");
    await s.tick(start + 11 * fiveMinutes, start + 11 * fiveMinutes);
    expect(recovered.mock.calls).toEqual([[{ kind: 'egg_hatch' }, 'reminder backlog cleared']]);
    enqueue(s, 'egg_hatch', 5);
    await s.tick(start + 12 * fiveMinutes, start + 12 * fiveMinutes);
    await s.tick(start + 13 * fiveMinutes, start + 13 * fiveMinutes);
    expect(warn).toHaveBeenCalledTimes(3);
    expect(recovered).toHaveBeenCalledTimes(1);
  });

  it('keeps a failed acknowledgement visible without replaying the send', async () => {
    const { db, scheduler: s } = makeCtx();
    const warn = vi.spyOn(logger, 'warn');
    const recovered = vi.spyOn(logger, 'info');
    const sent = vi.fn(async () => {});
    s.register('egg_hatch', sent);
    enqueue(s, 'egg_hatch', 1);
    db.$client.exec(`CREATE TRIGGER reject_ack BEFORE UPDATE OF handled_at_ms ON timers
      BEGIN SELECT RAISE(ABORT, 'acknowledgement failed'); END`);
    await s.tick(0, 0);
    db.$client.exec('DROP TRIGGER reject_ack');
    await s.tick(fiveMinutes, fiveMinutes);
    await s.tick(2 * fiveMinutes, 2 * fiveMinutes);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      { kind: 'egg_hatch', stalled: 1, oldestMs: fiveMinutes }, 'reminder timers stalled');
    expect(recovered).not.toHaveBeenCalled();
    expect(sent).toHaveBeenCalledOnce();
    expect(db.select().from(schema.timers).get()?.handledAt).toBeNull();
  });

  it('measures elapsed time separately from clock changes that leave the timer due', async () => {
    const { db, scheduler: s } = makeCtx();
    const warn = vi.spyOn(logger, 'warn');
    const recovered = vi.spyOn(logger, 'info');
    s.register('egg_hatch', async () => { throw new Error('failed'); });
    enqueue(s, 'egg_hatch', 1);
    await s.tick(1, 0);
    await s.tick(10 * fiveMinutes, 30_000);
    expect(warn).not.toHaveBeenCalled();
    await s.tick(11 * fiveMinutes, fiveMinutes);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      { kind: 'egg_hatch', stalled: 1, oldestMs: fiveMinutes }, 'reminder timers stalled');
    await s.tick(2, fiveMinutes + 30_000);
    expect(recovered).not.toHaveBeenCalled();
    db.delete(schema.timers).run();
    await s.tick(3, fiveMinutes + 60_000);
    expect(recovered).toHaveBeenCalledOnce();
  });

  it('keeps dispatching when a warning or recovery log throws', async () => {
    const { db, scheduler: s } = makeCtx();
    s.register('egg_hatch', async () => { throw new Error('failed'); });
    enqueue(s, 'egg_hatch', 1);
    await s.tick(0, 0);
    const unavailable = () => { throw new Error('log unavailable'); };
    const warn = vi.spyOn(logger, 'warn').mockImplementation(unavailable);
    const recovered = vi.spyOn(logger, 'info').mockImplementation(unavailable);
    const send = vi.fn(async () => {});
    s.register('other', send);
    enqueue(s, 'other', 2);
    expect(await s.tick(fiveMinutes, fiveMinutes)).toBe(1);
    db.$client.exec("DELETE FROM timers WHERE kind = 'egg_hatch'");
    enqueue(s, 'other', 3);
    expect(await s.tick(2 * fiveMinutes, 2 * fiveMinutes)).toBe(1);
    expect(send).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledOnce();
    expect(recovered).toHaveBeenCalledOnce();
  });

  it('keeps a single incident when a revised deadline was already due at the previous scan', async () => {
    const { db, scheduler: s } = makeCtx();
    const warn = vi.spyOn(logger, 'warn');
    const recovered = vi.spyOn(logger, 'info');
    s.register('egg_hatch', async () => { throw new Error('failed'); });
    enqueue(s, 'egg_hatch', 1);
    const start = 3_600_000;
    await s.tick(start, 0);
    await s.tick(start + fiveMinutes, fiveMinutes);
    db.update(schema.timers).set({ firesAt: 60_000 }).run();
    await s.tick(start + fiveMinutes + 30_000, fiveMinutes + 30_000);
    await s.tick(start + 3 * fiveMinutes, 3 * fiveMinutes);
    expect(warn).toHaveBeenCalledOnce();
    expect(recovered).not.toHaveBeenCalled();
  });

  it('does not age a future occurrence from an earlier pending one', async () => {
    const { db, scheduler: s } = makeCtx();
    const warn = vi.spyOn(logger, 'warn');
    const recovered = vi.spyOn(logger, 'info');
    let finish!: () => void;
    const waiting = new Promise<void>(resolve => { finish = resolve; });
    s.register('expedition_return', () => waiting);
    enqueue(s, 'expedition_return', 1);
    const running = s.tick(0, 0);
    try {
      db.update(schema.timers).set({ firesAt: fiveMinutes }).run();
      await s.tick(fiveMinutes, fiveMinutes);
      expect(warn).not.toHaveBeenCalled();
      await s.tick(2 * fiveMinutes, 2 * fiveMinutes);
      expect(warn).toHaveBeenCalledOnce();
      db.update(schema.timers).set({ firesAt: 4 * fiveMinutes }).run();
      await s.tick(3 * fiveMinutes, 3 * fiveMinutes);
      expect(recovered).toHaveBeenCalledExactlyOnceWith({ kind: 'expedition_return' }, 'reminder backlog cleared');
    } finally { finish(); }
    await running;
  });
});

describe('Scheduler', () => {
  it('fires due timers once, in order, and skips future ones', async () => {
    const ctx = makeCtx();
    const s = new Scheduler(ctx.db);
    const fired: number[] = [];
    s.register('test', async (t) => { fired.push(t.refId); });
    s.enqueue({ kind: 'test', userId: 'u1', refId: 1, originGuildId: null, firesAt: 100 });
    s.enqueue({ kind: 'test', userId: 'u1', refId: 2, originGuildId: null, firesAt: 200 });
    s.enqueue({ kind: 'test', userId: 'u1', refId: 3, originGuildId: null, firesAt: 999 });
    expect(await s.tick(250)).toBe(2);
    expect(fired).toEqual([1, 2]);
    expect(await s.tick(250)).toBe(0);        // no double-fire
  });

  it('isolates a throwing handler and does not retry it in-process', async () => {
    const ctx = makeCtx();
    const s = new Scheduler(ctx.db);
    s.register('bad', async () => { throw new Error('x'); });
    const ok: number[] = [];
    s.register('good', async (t) => { ok.push(t.refId); });
    s.enqueue({ kind: 'bad', userId: 'u1', refId: 1, originGuildId: null, firesAt: 1 });
    s.enqueue({ kind: 'good', userId: 'u1', refId: 2, originGuildId: null, firesAt: 2 });
    expect(await s.tick(10)).toBe(1);         // only 'good' counts as fired
    expect(ok).toEqual([2]);
    expect(await s.tick(10)).toBe(0);         // 'bad' not retried (in attempted set)
  });

  it('ignores timers whose kind has no registered handler', async () => {
    const ctx = makeCtx();
    const s = new Scheduler(ctx.db);
    s.enqueue({ kind: 'unregistered', userId: 'u1', refId: 1, originGuildId: null, firesAt: 1 });
    expect(await s.tick(10)).toBe(0);
  });

  it('a fresh Scheduler over the same DB retries a timer whose handler failed (restart recovery)', async () => {
    const ctx = makeCtx();
    const s1 = ctx.scheduler;
    s1.register('flaky', async () => { throw new Error('down'); });
    s1.enqueue({ kind: 'flaky', userId: 'u1', refId: 1, originGuildId: null, firesAt: 10 });
    expect(await s1.tick(20)).toBe(0);            // attempted, failed, blocked in-process
    expect(await s1.tick(30)).toBe(0);            // still blocked by the attempted set
    const s2 = new Scheduler(ctx.db);             // simulated restart
    let fired = 0;
    s2.register('flaky', async () => { fired++; });
    expect(await s2.tick(40)).toBe(1);
    expect(fired).toBe(1);
  });
  it('dispatches a due timer once when its handler becomes available after the first tick', async () => {
    const { scheduler } = makeCtx();
    scheduler.enqueue({ kind: 'late', userId: 'u1', refId: 1, originGuildId: null, firesAt: 10 });
    expect(await scheduler.tick(20)).toBe(0);
    let fired = 0;
    scheduler.register('late', async () => { fired++; });
    expect(await scheduler.tick(30)).toBe(1);
    expect(await scheduler.tick(40)).toBe(0);
    expect(fired).toBe(1);
  });

  it.each(['kind', 'timer'] as const)('allows a second takeover with a stale %s invocation still waiting', async scope => {
    const a = makeCtx();
    const b = makeCtx({ db: a.db });
    const gates = [0, 1, 2].map(() => {
      let release!: () => void;
      const promise = new Promise<void>(done => { release = done; });
      return { release, promise };
    });
    const workers: string[] = [];
    const pending: Promise<number>[] = [];
    for (const ctx of [a, b]) {
      ctx.scheduler.register('job', async () => {
        workers.push(ctx === a ? 'a' : 'b');
        await gates[workers.length - 1]?.promise;
      }, { recurring: scope });
    }
    try {
      a.scheduler.enqueue({ kind: 'job', userId: '0', refId: 0, originGuildId: null, firesAt: 1 });
      pending.push(a.scheduler.tick(1, 0));
      expect(await b.scheduler.tick(1, 0)).toBe(0);
      pending.push(b.scheduler.tick(1, 90_000));
      expect(workers).toEqual(['a', 'b']);
      expect(await a.scheduler.tick(1, 90_001)).toBe(0);
      pending.push(a.scheduler.tick(1, 180_001));
      expect(workers).toEqual(['a', 'b', 'a']);
      gates[0].release();
      gates[1].release();
      expect(await pending[0]).toBe(0);
      expect(await pending[1]).toBe(0);
      expect(a.db.select().from(schema.timers).get()?.handledAt).toBeNull();
      expect(a.db.select().from(schema.timerRuns).all()).toHaveLength(1);
      gates[2].release();
      expect(await pending[2]).toBe(1);
      expect(a.db.select().from(schema.timerRuns).all()).toHaveLength(0);
    } finally {
      for (const gate of gates) gate.release();
      await Promise.all(pending);
      a.db.$client.close();
    }
  });

  it('retries failed recurring ownership without blocking unrelated work', async () => {
    const { db, scheduler } = makeCtx();
    const warning = vi.spyOn(logger, 'warn').mockImplementation(() => { throw new Error('log unavailable'); });
    const news = vi.fn(async () => {});
    scheduler.register('news', news, { recurring: 'timer' });
    scheduler.register('other', async () => {});
    for (const kind of ['news', 'other']) {
      scheduler.enqueue({ kind, userId: '0', refId: 0, originGuildId: null, firesAt: 1 });
    }
    try {
      db.$client.exec("CREATE TRIGGER busy BEFORE INSERT ON timer_runs BEGIN SELECT RAISE(ABORT, 'busy'); END");
      expect(await scheduler.tick(10)).toBe(1);
      expect(news).not.toHaveBeenCalled();
      expect(db.select().from(schema.timerRuns).all()).toEqual([]);
      db.$client.exec('DROP TRIGGER busy');
      expect(await scheduler.tick(20)).toBe(1);
      expect(news).toHaveBeenCalledOnce();
      expect(db.select().from(schema.timerRuns).all()).toEqual([]);
    } finally {
      warning.mockRestore();
      db.$client.close();
    }
  });

  it('releases a recurring run without consuming a future reschedule', async () => {
    const { db, scheduler } = makeCtx();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    scheduler.register('sweep', () => gate, { recurring: 'kind' });
    scheduler.enqueue({ kind: 'sweep', userId: '0', refId: 0, originGuildId: null, firesAt: 10 });
    const first = scheduler.tick(20);
    try {
      db.update(schema.timers).set({ firesAt: 50 }).run();
      release();
      await first;
      expect(db.select().from(schema.timerRuns).all()).toEqual([]);
      expect(db.select().from(schema.timers).get()?.handledAt).toBeNull();
      expect(await scheduler.tick(49)).toBe(0);
      expect(await scheduler.tick(50)).toBe(1);
    } finally {
      release();
      await first;
      db.$client.close();
    }
  });

  it('starts observing ownership after a slow backlog warning returns', async () => {
    const a = makeCtx();
    const b = makeCtx({ db: a.db });
    let release!: () => void;
    const waiting = new Promise<void>(done => { release = done; });
    a.scheduler.register('news', () => waiting, { recurring: 'timer' });
    const alternative = vi.fn(async () => {});
    b.scheduler.register('news', alternative, { recurring: 'timer' });
    b.scheduler.register('slow', () => waiting);
    b.scheduler.enqueue({ kind: 'slow', userId: '0', refId: 0, originGuildId: null, firesAt: 0 });
    const slow = b.scheduler.tick(0, 0);
    a.scheduler.enqueue({ kind: 'news', userId: '0', refId: 0, originGuildId: null, firesAt: 1 });
    const running = a.scheduler.tick(1, 0);
    let elapsed = 300_000;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => { elapsed += 100_000; });
    try {
      expect(await b.scheduler.tick(1)).toBe(0);
      expect(warn).toHaveBeenCalledOnce();
      expect(await b.scheduler.tick(2)).toBe(0);
      expect(alternative).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
      warn.mockRestore();
      release();
      await Promise.all([slow, running]);
      a.db.$client.close();
    }
  });

  it('does not count time spent awaiting another handler as silence from a new owner', async () => {
    const a = makeCtx();
    const b = makeCtx({ db: a.db });
    let unblock!: () => void;
    let finish!: () => void;
    const slow = new Promise<void>(resolve => { unblock = resolve; });
    const news = new Promise<void>(resolve => { finish = resolve; });
    const competing = vi.fn(async () => {});
    a.scheduler.register('news', () => news, { recurring: 'timer' });
    b.scheduler.register('other', () => slow);
    b.scheduler.register('news', competing, { recurring: 'timer' });
    for (const kind of ['other', 'news']) {
      a.scheduler.enqueue({ kind, userId: '0', refId: 0, originGuildId: null, firesAt: 1 });
    }
    const delayed = b.scheduler.tick(1, 0);
    // The first tick did not see this new owner until its slow job returned.
    const running = a.scheduler.tick(100_000, 100_000);
    try {
      unblock();
      expect(await delayed).toBe(1);
      expect(await b.scheduler.tick(100_001, 100_001)).toBe(0);
      expect(competing).not.toHaveBeenCalled();
      finish();
      expect(await running).toBe(1);
    } finally {
      unblock();
      finish();
      await Promise.all([delayed, running]);
      a.db.$client.close();
    }
  });

  it('does not retry a scheduling failure from an older overlapping tick', async () => {
    const { scheduler } = makeCtx();
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    let attempts = 0;
    scheduler.register('slow', () => waiting);
    scheduler.register('recurring', async () => {
      if (++attempts === 1) throw new SuccessorUnavailable();
    });
    for (const kind of ['slow', 'recurring']) {
      scheduler.enqueue({ kind, userId: '0', refId: 0, originGuildId: null, firesAt: 1 });
    }
    const older = scheduler.tick(2);
    try { expect(await scheduler.tick(3)).toBe(0); }
    finally { release(); }
    expect(await older).toBe(1);
    expect(attempts).toBe(1);
    expect(await scheduler.tick(4)).toBe(1);
    expect(attempts).toBe(2);
  });

  it('does not replay a later backlog entry after an overlapping tick finished it', async () => {
    const { scheduler } = makeCtx();
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const visits: number[] = [];
    scheduler.register('dig', async timer => {
      visits.push(timer.refId);
      if (timer.refId === 1) await waiting;
    });
    for (const id of [1, 2]) {
      scheduler.enqueue({ kind: 'dig', userId: 'u1', refId: id, originGuildId: null, firesAt: id });
    }
    const first = scheduler.tick(20);
    try {
      expect(await scheduler.tick(21)).toBe(1);
    } finally {
      release();
    }
    expect(await first).toBe(1);
    expect(visits).toEqual([1, 2]);
  });

  it.each([{ rescheduled: 5, next: 0 }, { rescheduled: 50, next: 1 }])(
    'preserves the next dispatch if an in-flight timer moves to $rescheduled', async ({ rescheduled, next }) => {
      const { db, scheduler } = makeCtx();
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      scheduler.register('paused', async () => { await gate; });
      scheduler.enqueue({ kind: 'paused', userId: 'u1', refId: 1, originGuildId: null, firesAt: 10 });
      const first = scheduler.tick(20);
      db.update(schema.timers).set({ firesAt: rescheduled }).run();
      release();
      expect(await first).toBe(1);
      expect(await scheduler.tick(21)).toBe(0);
      expect(await scheduler.tick(50)).toBe(next);
    });

  it('an in-flight timer is not double-fired by an overlapping tick', async () => {
    const ctx = makeCtx();
    const s = ctx.scheduler;
    let release!: () => void;
    const gate = new Promise<void>((res) => { release = res; });
    let calls = 0;
    s.register('slow', async () => { calls++; await gate; });
    s.enqueue({ kind: 'slow', userId: 'u1', refId: 1, originGuildId: null, firesAt: 10 });
    const first = s.tick(20);                     // starts, blocks in the handler
    const second = await s.tick(21);              // overlapping tick sees it in `attempted`
    expect(second).toBe(0);
    release();
    expect(await first).toBe(1);
    expect(calls).toBe(1);
  });
});
