import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createDb, schema } from '../src/core/db/index.js';
import { logger } from '../src/core/logger.js';
import { initialReminderSetup } from '../src/initial-reminders.js';
import { ALERT_TIMER, SWEEP_MS } from '../src/modules/park/alert-sweep.js';
import { WORLD_TIMER } from '../src/modules/world/broadcast.js';
import { makeCtx } from './harness.js';

describe('starting recurring reminders', () => {
  it('keeps both missing timers retryable after a real writer lock, then schedules each exactly once', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dw-initial-reminders-'));
    const path = join(dir, 'test.sqlite');
    const midnight = 86_400_000;
    const readyAt = midnight - 30_000;
    const ctx = makeCtx({ db: createDb(path), nowMs: readyAt }), other = createDb(path);
    const warn = vi.spyOn(logger, 'warn'), info = vi.spyOn(logger, 'info');
    try {
      Object.assign(ctx.config.modules, { world: true, park: true });
      const arm = initialReminderSetup(ctx);
      ctx.db.$client.pragma('busy_timeout = 37');
      other.transaction(() => {
        arm();
        ctx.setNow(midnight);
        arm();
      }, { behavior: 'immediate' });
      expect(ctx.db.select().from(schema.timers).all()).toEqual([]);
      expect(warn.mock.calls).toEqual([
        [{ kind: WORLD_TIMER }, 'initial reminder timer delayed by database lock'],
        [{ kind: ALERT_TIMER }, 'initial reminder timer delayed by database lock'],
      ]);
      expect(ctx.db.$client.pragma('busy_timeout', { simple: true })).toBe(37);
      ctx.setNow(midnight + SWEEP_MS);
      arm();
      const pending = ctx.db.select().from(schema.timers).all();
      expect(pending.map(t => t.kind).sort()).toEqual([ALERT_TIMER, WORLD_TIMER].sort());
      expect(pending.find(t => t.kind === WORLD_TIMER)?.firesAt).toBe(midnight);
      expect(pending.find(t => t.kind === ALERT_TIMER)?.firesAt).toBe(readyAt + SWEEP_MS);
      expect(info.mock.calls).toEqual([
        [{ kind: WORLD_TIMER }, 'initial reminder timer recovered'],
        [{ kind: ALERT_TIMER }, 'initial reminder timer recovered'],
      ]);
      arm();
      expect(ctx.db.select().from(schema.timers).all()).toEqual(pending);
      expect(ctx.db.$client.pragma('busy_timeout', { simple: true })).toBe(37);
    } finally {
      warn.mockRestore(); info.mockRestore();
      other.$client.close(); ctx.db.$client.close(); rmSync(dir, { recursive: true, force: true });
    }
  });

  it('arms care immediately when only world setup is delayed and preserves its timer during retry', () => {
    const ctx = makeCtx();
    Object.assign(ctx.config.modules, { world: true, park: true });
    const arm = initialReminderSetup(ctx);
    vi.spyOn(ctx.scheduler, 'enqueue').mockImplementationOnce(() => {
      throw new Database.SqliteError('synthetic lock', 'SQLITE_LOCKED');
    });
    arm();
    const care = ctx.db.select().from(schema.timers).get();
    expect(care?.kind).toBe(ALERT_TIMER);
    ctx.setNow(30_000);
    arm();
    const timers = ctx.db.select().from(schema.timers).all();
    expect(timers).toHaveLength(2);
    expect(timers).toEqual(expect.arrayContaining([care, expect.objectContaining({ kind: WORLD_TIMER })]));
  });

  it('propagates other database failures and restores the connection timeout', () => {
    const ctx = makeCtx();
    ctx.config.modules.world = true;
    const arm = initialReminderSetup(ctx);
    ctx.db.$client.pragma('busy_timeout = 87');
    const failure = new Database.SqliteError('synthetic disk failure', 'SQLITE_FULL');
    vi.spyOn(ctx.scheduler, 'enqueue').mockImplementationOnce(() => { throw failure; });
    expect(arm).toThrow(failure);
    expect(ctx.db.$client.pragma('busy_timeout', { simple: true })).toBe(87);
    expect(ctx.db.select().from(schema.timers).all()).toEqual([]);
  });

  it('skips disabled timers and leaves an overdue enabled timer available to its normal handler', () => {
    const ctx = makeCtx({ nowMs: 60_000 });
    ctx.config.modules.world = true;
    ctx.scheduler.enqueue({ kind: WORLD_TIMER, userId: '0', refId: 0, originGuildId: null, firesAt: 1 });
    const before = ctx.db.select().from(schema.timers).all();
    initialReminderSetup(ctx)();
    expect(ctx.db.select().from(schema.timers).all()).toEqual(before);
  });
});
