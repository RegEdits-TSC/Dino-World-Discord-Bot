import { describe, it, expect } from 'vitest';
import { Scheduler, SuccessorUnavailable } from '../src/core/scheduler.js';
import { schema } from '../src/core/db/index.js';
import { makeCtx } from './harness.js';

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
