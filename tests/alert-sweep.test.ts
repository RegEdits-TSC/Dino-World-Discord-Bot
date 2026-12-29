import { EventEmitter } from 'node:events';
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { and, eq, isNull } from 'drizzle-orm';
import { makeCtx as makeTestCtx, fakeButton, fakeCommand, testRegistry } from './harness.js';
import { routeInteraction } from '../src/core/router.js';
import { logger } from '../src/core/logger.js';
import { clientSender } from '../src/core/notify.js';
import { createDb, schema } from '../src/core/db/index.js';
import type { NotifyPayload, Sender } from '../src/core/notify.js';
import { armAlertSweep, registerCareSweep, alertSweepHandler, ALERT_TIMER, SWEEP_MS } from '../src/modules/park/alert-sweep.js';
import { ESCAPE_WARN_MS, GRACE_MS, HUNGER_DRAIN_MS } from '../src/core/clock.js';
import { claimSeason, rollSeason, trackSeasonAction } from '../src/modules/daily/season.js';
import { InteractionContextType, MessageFlags, type ButtonInteraction } from 'discord.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import { getOrCreateUser, pendingIncome } from '../src/modules/park/service.js';
import { beginDeletion, resolveDeletion } from '../src/modules/account/service.js';
import { adminReset } from '../src/modules/admin/service.js';
import { reserveCareDm } from '../src/modules/park/alert-record.js';
import { track } from '../src/core/stats.js';

function makeCtx(options: Parameters<typeof makeTestCtx>[0] = {}) {
  const ctx = makeTestCtx(options);
  ctx.config.modules.park = true;
  return ctx;
}

function capture() {
  const dms: Array<{ userId: string; payload: NotifyPayload }> = [];
  const sender: Sender = {
    channelSend: async () => { throw new Error('alerts are DM-only'); },
    dmSend: async (userId, payload) => { dms.push({ userId, payload }); },
  };
  return { dms, sender };
}

// A Triceratops in a herbivore paddock fed at t=0, with no biome-matching decor
// (seedAtRiskPlayer's lot has none), sits at paddockFit 0.75 rather than 1.0 —
// see clock.ts's paddockFit. At fit 0.75 the comfort-threshold hunger is
// (0.25/0.75)*100 = 33.3%, so the crossing lands at 2/3 of the drain window, not
// 3/4. Matches tests/alert-detect.test.ts's pinned escapeAt for this exact fixture.
const ESCAPE_AT = HUNGER_DRAIN_MS * (2 / 3) + GRACE_MS;

function seedAtRiskPlayer(ctx: ReturnType<typeof makeCtx>, id = 'u1') {
  ctx.db.insert(schema.users).values({ discordId: id, lastCollectAt: 0, createdAt: 0 }).run();
  const lot = ctx.db.insert(schema.lots)
    .values({ userId: id, type: 'paddock', kind: 'herbivore_paddock', name: 'p' }).returning().get();
  ctx.db.insert(schema.dinos).values({
    userId: id, lotId: lot.id, speciesId: 'triceratops', hunger: 100, lastFedAt: 0, hatchedAt: 0,
  }).run();
}

// id 999, deliberately: the handler's re-arm excludes its OWN row by id, and the rows it
// inserts start at 1. A fake id of 1 would collide with the first inserted row, making the
// re-arm exclude the real successor and enqueue a second one — the test would then assert
// the bug rather than the fix.
const timer = (firesAt: number) =>
  ({ id: 999, kind: ALERT_TIMER, userId: '0', refId: 0, originGuildId: null, firesAt, handledAt: null });

describe('reminder account and park boundaries', () => {
  async function reminder(legacy = false) {
    const ctx = makeCtx({ nowMs: ESCAPE_AT - ESCAPE_WARN_MS });
    ctx.config.modules.daily = true;
    seedAtRiskPlayer(ctx);
    if (!legacy) ctx.db.update(schema.users).set({ parkInstance: 'original-account' }).run();
    const { dms, sender } = capture();
    await alertSweepHandler(sender, ctx)(timer(ctx.now()));
    const payload = dms[0].payload;
    if (typeof payload === 'string') throw new Error('missing alert controls');
    const ids = payload.components![0].toJSON().components.flatMap(c => 'custom_id' in c ? [c.custom_id] : []);
    expect(ids.join(' ')).not.toContain('original-account');
    const collect = ids.find(id => id.startsWith('alert:bank:'))!;
    const mute = ids.find(id => id.startsWith('alert:silence:'))!;
    expect(collect).toBeDefined();
    expect(mute).toBeDefined();
    const changes = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
    const user = () => ctx.db.select().from(schema.users).get()!;
    const click = async (customId: string, actor = 'u1', guild?: string) => {
      const i = fakeButton({ customId, user: actor, guild, createdTimestamp: ctx.now() });
      await routeInteraction(ctx, testRegistry, i.asInteraction(), dailyRouterHooks);
      return i;
    };
    ctx.setNow(ctx.now() + 1);
    return { ctx, collect, mute, changes, user, click };
  }

  it.each([false, true])('expires Collect after reset and keeps Mute on the same DM (legacy=%s)', async legacy => {
    const { ctx, collect, mute, changes, user, click } = await reminder(legacy);
    adminReset(ctx, 'u1');
    ctx.db.update(schema.users).set({ pendingParkCash: 325, displayName: 'Replacement' }).run();
    const original = user();
    const before = changes();
    const stale = await click(collect);
    expect(stale.deferOpts).toEqual([{ kind: 'update' }]);
    expect(stale.replyKinds).toEqual(['followUp']);
    expect(stale.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('expired') });
    expect(changes()).toBe(before);
    expect(original.alertsEnabled).toBe(true);
    expect((await click(mute)).replyKinds).toEqual(['editReply']);
    expect(user()).toEqual({ ...original, alertsEnabled: false });
    expect(ctx.db.select().from(schema.dailyQuests).all()).toHaveLength(0);
    expect(ctx.db.select().from(schema.seasonProgress).all()).toHaveLength(0);
  });

  it.each([false, true])('expires both controls after deletion and same-instant recreation (legacy=%s)', async legacy => {
    const { ctx, collect, mute, changes, click, user } = await reminder(legacy);
    expect(resolveDeletion(ctx, 'u1', beginDeletion(ctx, 'u1')!, true)).toBe('deleted');
    for (const reopen of [false, true]) {
      if (reopen) {
        getOrCreateUser(ctx, 'u1', 'Replacement');
        ctx.db.update(schema.users).set({ pendingParkCash: 325 }).run();
      }
      const before = changes();
      for (const id of [collect, mute]) {
        expect((await click(id)).replies[0]).toMatchObject({ content: expect.stringContaining('expired') });
      }
      expect(changes()).toBe(before);
    }
    expect(user()).toMatchObject({ pendingParkCash: 325, alertsEnabled: true });
  });

  it('rejects old formats, malformed IDs, other users and channel copies without writes', async () => {
    const { collect, mute, changes, click } = await reminder();
    const before = changes();
    for (const id of ['alert:collect:u1', 'alert:mute:u1', collect + ':', mute + ':x', mute.split(':').slice(0, 4).join(':')]) {
      expect((await click(id)).replies[0]).toMatchObject({ content: expect.stringContaining('expired') });
    }
    for (const id of [collect, mute]) {
      expect((await click(id, 'other')).replies[0]).toMatchObject({ content: expect.stringContaining('not your park') });
      expect((await click(id, 'u1', 'g')).replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    }
    expect(changes()).toBe(before);
  });

  it('rejects a guildless ephemeral private-channel message outside the bot DM', async () => {
    const { ctx, collect, mute, changes } = await reminder();
    const before = changes();
    for (const customId of [collect, mute]) {
      const i = fakeButton({ customId, user: 'u1', ephemeral: true, createdTimestamp: ctx.now() });
      const interaction = i.asInteraction();
      Object.assign(interaction, { context: InteractionContextType.PrivateChannel });
      await routeInteraction(ctx, testRegistry, interaction, dailyRouterHooks);
      expect(i.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('expired') });
    }
    expect(changes()).toBe(before);
  });

  it('samples available cash after progress preparation on an older same-park reminder', async () => {
    const { ctx, collect, user } = await reminder();
    const start = ctx.now();
    ctx.db.update(schema.dinos).set({ hunger: 100, lastFedAt: start }).run();
    ctx.db.update(schema.users).set({ pendingParkCash: 4.99999, lastCollectAt: start }).run();
    const before = user().cash;
    const i = fakeButton({ customId: collect, user: 'u1', createdTimestamp: start });
    expect(pendingIncome(ctx, 'u1')).toBe(4);
    await routeInteraction(ctx, testRegistry, i.asInteraction(), {
      ...dailyRouterHooks,
      preDispatch(operation, id) {
        const prepared = dailyRouterHooks.preDispatch!(operation, id);
        ctx.setNow(start + 100);
        return prepared;
      },
    });
    expect(user().cash - before).toBe(5);
    expect(user().lastCollectAt).toBe(start + 100);
    expect(i.replies[0]).toMatchObject({ content: expect.stringContaining('**5**') });
  });

  it('acknowledges before writing and rechecks a reset during the acknowledgement', async () => {
    const { ctx, collect, user, changes } = await reminder();
    const i = fakeButton({ customId: collect, user: 'u1', createdTimestamp: ctx.now() });
    const interaction = i.asInteraction() as ButtonInteraction;
    const defer = interaction.deferUpdate.bind(interaction);
    const before = changes();
    let during: unknown;
    let writerOpen: boolean | undefined;
    vi.spyOn(interaction, 'deferUpdate').mockImplementationOnce(async () => {
      during = changes();
      writerOpen = ctx.db.$client.inTransaction;
      adminReset(ctx, 'u1');
      ctx.db.update(schema.users).set({ pendingParkCash: 325 }).run();
      return defer();
    });
    await routeInteraction(ctx, testRegistry, interaction, dailyRouterHooks);
    expect(during).toBe(before);
    expect(writerOpen).toBe(false);
    expect(i.replyKinds).toEqual(['followUp']);
    expect(i.replies[0]).toMatchObject({ content: expect.stringContaining('expired') });
    expect(user().pendingParkCash).toBe(325);
  });

  it('keeps a committed payment when Discord cannot edit the DM and an immediate retry pays nothing', async () => {
    const { ctx, collect, user, click } = await reminder();
    const before = user().cash;
    const i = fakeButton({ customId: collect, user: 'u1', createdTimestamp: ctx.now() });
    const interaction = i.asInteraction() as ButtonInteraction;
    vi.spyOn(interaction, 'editReply').mockRejectedValueOnce(new Error('fixture'));
    await routeInteraction(ctx, testRegistry, interaction, dailyRouterHooks);
    const paid = user().cash;
    expect(paid).toBeGreaterThan(before);
    expect(i.deferOpts).toEqual([{ kind: 'update' }]);
    expect(i.replyKinds).toEqual(['followUp']);
    expect(i.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('/park view') });
    expect((await click(collect)).replies[0]).toMatchObject({ content: expect.stringContaining('Nothing to collect') });
    expect(user().cash).toBe(paid);
    expect(ctx.db.select().from(schema.txLog).where(eq(schema.txLog.reason, 'collect')).all()).toHaveLength(1);
  });

  it('rolls back payment, escape and progress on failure and pays once on retry', async () => {
    const { ctx, collect, user, click } = await reminder();
    ctx.setNow(ESCAPE_AT + 1000);
    const before = user();
    ctx.db.$client.exec("CREATE TRIGGER fail_alert BEFORE INSERT ON tx_log BEGIN SELECT RAISE(ABORT,'fixture'); END;");
    expect((await click(collect)).replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    expect(user()).toEqual(before);
    expect(ctx.db.select().from(schema.dinos).get()!.escapedAt).toBeNull();
    expect(ctx.db.select().from(schema.dailyQuests).all()).toHaveLength(0);
    ctx.db.$client.exec('DROP TRIGGER fail_alert');
    expect((await click(collect)).replyKinds).toEqual(['editReply']);
    const paid = user().cash;
    expect(paid).toBeGreaterThan(before.cash);
    expect(ctx.db.select().from(schema.dinos).get()!.escapedAt).not.toBeNull();
    expect(ctx.db.select().from(schema.dailyQuests).all().length).toBeGreaterThan(0);
    await click(collect);
    expect(user().cash).toBe(paid);
    expect(ctx.db.select().from(schema.txLog).where(eq(schema.txLog.reason, 'collect')).all()).toHaveLength(1);
  });
});

describe('alert sweep', () => {
  it('warns once during a stuck care DM and reports recovery without sending twice', async () => {
    const ctx = makeCtx({ nowMs: ESCAPE_AT - ESCAPE_WARN_MS });
    seedAtRiskPlayer(ctx);
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const dmSend = vi.fn(() => wait);
    const warn = vi.spyOn(logger, 'warn');
    const info = vi.spyOn(logger, 'info');
    registerCareSweep(ctx, { ...capture().sender, dmSend });
    armAlertSweep(ctx);
    const start = ctx.now() + SWEEP_MS;
    ctx.setNow(start);
    const first = ctx.scheduler.tick(start, 0);
    try {
      const other = vi.fn(async () => {});
      ctx.scheduler.register('other', other);
      ctx.scheduler.enqueue({ kind: 'other', userId: '0', refId: 0, originGuildId: null, firesAt: start + 30_000 });
      for (let i = 1; i <= 60; i++) {
        ctx.setNow(start + i * 30_000);
        await ctx.scheduler.tick(ctx.now(), ctx.now() - start);
      }
      expect(other).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        { kind: ALERT_TIMER, stalled: 1, oldestMs: 300_000 }, 'reminder timers stalled');
      expect(info).not.toHaveBeenCalled();
      release();
      await first;
      await ctx.scheduler.tick(ctx.now(), ctx.now() - start);
      await ctx.scheduler.tick(ctx.now() + 30_000, ctx.now() - start + 30_000);
      expect(info).toHaveBeenCalledExactlyOnceWith({ kind: ALERT_TIMER }, 'reminder backlog cleared');
      expect(dmSend).toHaveBeenCalledOnce();
    } finally {
      release();
      await first;
      warn.mockRestore();
      info.mockRestore();
    }
  });

  it('continues past a failed care reservation even when its warning cannot be written', async () => {
    const ctx = makeCtx({ nowMs: ESCAPE_AT - ESCAPE_WARN_MS });
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => { throw new Error('log unavailable'); });
    try {
      seedAtRiskPlayer(ctx, 'first');
      seedAtRiskPlayer(ctx, 'second');
      ctx.db.$client.exec(`CREATE TRIGGER stop_first BEFORE INSERT ON alerts_sent
        WHEN NEW.user_id = 'first' BEGIN SELECT RAISE(ABORT, 'fixture'); END;`);
      const { sender, dms } = capture();
      await alertSweepHandler(sender, ctx)(timer(ctx.now()));
      expect(warn).toHaveBeenCalledOnce();
      expect(dms.map(dm => dm.userId)).toEqual(['second']);
    } finally {
      warn.mockRestore();
      ctx.db.$client.close();
    }
  });

  it('keeps a successor on another worker pending until the original care sweep finishes', async () => {
    const a = makeCtx({ nowMs: ESCAPE_AT - ESCAPE_WARN_MS });
    const b = makeCtx({ db: a.db, nowMs: a.now() });
    seedAtRiskPlayer(a);
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const { dms, sender } = capture();
    registerCareSweep(a, { ...sender, dmSend: async (user, payload) => {
      dms.push({ userId: user, payload });
      await wait;
    } });
    registerCareSweep(b, sender);
    armAlertSweep(a);
    a.setNow(a.now() + SWEEP_MS);
    const first = a.scheduler.tick(a.now(), 0);
    try {
      expect(dms).toHaveLength(1);
      b.setNow(a.now() + SWEEP_MS);
      expect(await b.scheduler.tick(b.now(), 0)).toBe(0);
      expect(b.db.select().from(schema.timers).all().filter(t => t.handledAt === null)).toHaveLength(2);
      release();
      expect(await first).toBe(1);
      expect(await b.scheduler.tick(b.now(), 30_000)).toBe(1);
      expect(dms).toHaveLength(1);
      expect(b.db.select().from(schema.timerRuns).all()).toHaveLength(0);
    } finally {
      release();
      await first;
      a.db.$client.close();
    }
  });

  it('keeps a successor pending while this worker is still delivering the previous sweep', async () => {
    const ctx = makeCtx({ nowMs: ESCAPE_AT - ESCAPE_WARN_MS });
    seedAtRiskPlayer(ctx);
    const { sender } = capture();
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    registerCareSweep(ctx, { ...sender, dmSend: () => wait });
    armAlertSweep(ctx);
    ctx.setNow(ctx.now() + SWEEP_MS);
    const first = ctx.scheduler.tick(ctx.now());
    ctx.setNow(ctx.now() + SWEEP_MS);
    ctx.scheduler.register('unrelated', async () => {});
    ctx.scheduler.enqueue({ kind: 'unrelated', userId: 'u1', refId: 1, originGuildId: null, firesAt: ctx.now() });
    try {
      expect(await ctx.scheduler.tick(ctx.now())).toBe(1);
    } finally { release(); }
    expect(await first).toBe(1);
    expect(await ctx.scheduler.tick(ctx.now())).toBe(1);
    const pending = ctx.db.select().from(schema.timers).where(isNull(schema.timers.handledAt)).all();
    expect(pending.map(row => row.firesAt)).toEqual([ctx.now() + SWEEP_MS]);
  });

  it('retries a failed successor before sending and converges duplicate due rows', async () => {
    const ctx = makeCtx({ nowMs: ESCAPE_AT - ESCAPE_WARN_MS });
    seedAtRiskPlayer(ctx);
    const { sender, dms } = capture();
    registerCareSweep(ctx, sender);
    armAlertSweep(ctx);
    ctx.setNow(ctx.now() + SWEEP_MS);
    ctx.scheduler.enqueue({ kind: ALERT_TIMER, userId: '0', refId: 0, originGuildId: null, firesAt: ctx.now() });
    ctx.db.$client.exec("CREATE TRIGGER unavailable BEFORE INSERT ON timers BEGIN SELECT RAISE(ABORT, 'simulated'); END");
    expect(await ctx.scheduler.tick(ctx.now())).toBe(0);
    expect(dms).toHaveLength(0);
    ctx.db.$client.exec('DROP TRIGGER unavailable');
    ctx.setNow(ctx.now() + 30000);
    expect(await ctx.scheduler.tick(ctx.now())).toBe(2);
    expect(dms).toHaveLength(1);
    const pending = ctx.db.select().from(schema.timers).where(isNull(schema.timers.handledAt)).all();
    expect(pending.map(row => row.firesAt)).toEqual([ctx.now() + SWEEP_MS]);
  });

  it('preserves the pending sweep when a disabled process ticks after an enabled restart', async () => {
    const enabled = makeCtx({ nowMs: ESCAPE_AT - ESCAPE_WARN_MS });
    const disabled = makeCtx({ db: enabled.db, nowMs: enabled.now() });
    disabled.config.modules.park = false;
    seedAtRiskPlayer(enabled);
    const { sender, dms } = capture();
    armAlertSweep(disabled);
    expect(enabled.db.select().from(schema.timers).all()).toEqual([]);
    armAlertSweep(enabled);
    registerCareSweep(disabled, sender);
    registerCareSweep(enabled, sender);
    armAlertSweep(enabled);
    enabled.setNow(enabled.now() + SWEEP_MS);
    expect(await disabled.scheduler.tick(enabled.now())).toBe(0);
    expect(dms).toEqual([]);
    expect(await enabled.scheduler.tick(enabled.now())).toBe(1);
    expect(dms).toHaveLength(1);
    expect(enabled.db.select().from(schema.timers).where(isNull(schema.timers.handledAt)).all()).toHaveLength(1);
  });

  it('serializes a changed cap with care selection and preserves its uncertain outcome', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dw-care-cap-'));
    const path = join(dir, 'test.db');
    const ctx = makeCtx({ db: createDb(path), nowMs: ESCAPE_AT - ESCAPE_WARN_MS });
    const other = createDb(path);
    try {
      seedAtRiskPlayer(ctx);
      other.$client.pragma('busy_timeout = 0');
      const shiftCap = () => other.update(schema.users).set({ lastCollectAt: 4 * 3_600_000 })
        .where(eq(schema.users.discordId, 'u1')).run();
      const now = ctx.now;
      let reads = 0;
      let writeError: unknown;
      ctx.now = () => {
        // First read starts the sweep. Second read selects this player's live conditions.
        if (++reads === 2) {
          try { shiftCap(); } catch (error) { writeError = error; }
        }
        return now();
      };
      const caps: number[] = [];
      const sender = capture().sender;
      sender.dmSend = async () => {
        caps.push(other.select().from(schema.alertsSent).where(eq(schema.alertsSent.kind, 'income_cap')).get()!.firedForMs);
        throw new Error('timed out after submission');
      };
      const sweep = () => alertSweepHandler(sender, ctx)(timer(now()));
      await sweep();
      expect(writeError).toMatchObject({ code: 'SQLITE_BUSY' });
      shiftCap();
      await sweep();
      await sweep();
      expect(caps).toHaveLength(2);
      expect(caps[1] - caps[0]).toBe(4 * 3_600_000);
      expect(other.select().from(schema.alertsSent).where(eq(schema.alertsSent.kind, 'income_cap')).get())
        .toMatchObject({ firedForMs: caps[1], deliveryState: 'uncertain', attempts: 1 });
    } finally {
      other.$client.close();
      ctx.db.$client.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('arms one timer and is idempotent on a second call', () => {
    const ctx = makeCtx();
    armAlertSweep(ctx); armAlertSweep(ctx);
    const rows = ctx.db.select().from(schema.timers)
      .where(and(eq(schema.timers.kind, ALERT_TIMER), isNull(schema.timers.handledAt))).all();
    expect(rows).toHaveLength(1);
    expect(rows[0].userId).toBe('0');         // sentinel: adminReset/fastForward filter by userId
    expect(rows[0].firesAt).toBe(ctx.now() + SWEEP_MS);
  });

  it('DMs an at-risk player exactly once, then stays quiet on the next sweep', async () => {
    const ctx = makeCtx({ nowMs: ESCAPE_AT - ESCAPE_WARN_MS });
    seedAtRiskPlayer(ctx);
    const { dms, sender } = capture();
    const handler = alertSweepHandler(sender, ctx);
    await handler(timer(ctx.now()));
    expect(dms).toHaveLength(1);
    expect(dms[0].userId).toBe('u1');
    // seedAtRiskPlayer's lastCollectAt: 0 puts the park past its income cap too, so this
    // round-trips BOTH alert keys, not just the escape one — stated explicitly so a future
    // seed "tidy-up" (e.g. lastCollectAt: ctx.now()) that silently drops income-cap
    // coverage fails this assertion instead of passing unnoticed. Symmetric for the escape
    // half: `now` sits exactly on the inclusive heads_up boundary (remaining === leadMs), so
    // without this line a regression that stopped the escape predicate from firing would
    // still pass every assertion above via the income-cap alert alone.
    expect(JSON.stringify(dms[0].payload)).toContain('Income capped');
    expect(JSON.stringify(dms[0].payload)).toContain('Unsettled dinos');
    ctx.setNow(ctx.now() + SWEEP_MS);
    await handler(timer(ctx.now()));
    expect(dms).toHaveLength(1);              // idempotent: same escapeAt, already recorded
  });

  it('re-running the SAME timer row does not double-alert', async () => {
    // Not reachable within a single process: scheduler.ts:28 adds the id to `attempted`
    // BEFORE the `await handler(t)`, so the due-snapshot filter (scheduler.ts:25) already
    // excludes this row from the very next tick (src/index.ts:42) of that same process.
    // This pins the two-process case instead — this repo's one-instance-per-token rule is
    // a convention the DB does not enforce, so a second stray process racing the same due
    // row is exactly the scenario `attempted` (an in-memory, per-process set) cannot stop.
    const ctx = makeCtx({ nowMs: ESCAPE_AT - ESCAPE_WARN_MS });
    seedAtRiskPlayer(ctx);
    const { dms, sender } = capture();
    const handler = alertSweepHandler(sender, ctx);
    await handler(timer(ctx.now()));
    await handler(timer(ctx.now()));
    expect(dms).toHaveLength(1);
  });

  it('never DMs a muted player', async () => {
    const ctx = makeCtx({ nowMs: ESCAPE_AT - ESCAPE_WARN_MS });
    seedAtRiskPlayer(ctx);
    ctx.db.update(schema.users).set({ alertsEnabled: false })
      .where(eq(schema.users.discordId, 'u1')).run();
    const { dms, sender } = capture();
    await alertSweepHandler(sender, ctx)(timer(ctx.now()));
    expect(dms).toHaveLength(0);
  });

  it('re-arms exactly once, and only when no other pending row exists', async () => {
    const ctx = makeCtx();
    const { sender } = capture();
    await alertSweepHandler(sender, ctx)(timer(ctx.now()));
    let pending = ctx.db.select().from(schema.timers)
      .where(and(eq(schema.timers.kind, ALERT_TIMER), isNull(schema.timers.handledAt))).all();
    expect(pending).toHaveLength(1);
    expect(pending[0].firesAt).toBe(ctx.now() + SWEEP_MS);
    // A duplicate pending row must make the next re-arm a no-op, so the pair converges
    // back to one instead of doubling every sweep (2^n).
    await alertSweepHandler(sender, ctx)(timer(ctx.now()));
    pending = ctx.db.select().from(schema.timers)
      .where(and(eq(schema.timers.kind, ALERT_TIMER), isNull(schema.timers.handledAt))).all();
    expect(pending).toHaveLength(1);
  });

  it('one player with a broken species id does not stop the others', async () => {
    // getSpecies throws on an unknown id and toClockDinos calls it per dino, so without
    // the per-user catch a single bad row kills alerts for the whole process.
    const ctx = makeCtx({ nowMs: ESCAPE_AT - ESCAPE_WARN_MS });
    ctx.db.insert(schema.users).values({ discordId: 'bad', lastCollectAt: 0, createdAt: 0 }).run();
    const badLot = ctx.db.insert(schema.lots)
      .values({ userId: 'bad', type: 'paddock', kind: 'herbivore_paddock', name: 'p' }).returning().get();
    ctx.db.insert(schema.dinos).values({
      userId: 'bad', lotId: badLot.id, speciesId: 'not_a_species', hunger: 100, lastFedAt: 0, hatchedAt: 0,
    }).run();
    seedAtRiskPlayer(ctx, 'u2');
    const { dms, sender } = capture();
    await expect(alertSweepHandler(sender, ctx)(timer(ctx.now()))).resolves.toBeUndefined();
    expect(dms.map((d) => d.userId)).toEqual(['u2']);
  });

  it('excludes its own still-pending row when re-arming, so a real due row still gets a successor', async () => {
    // Scheduler.tick writes handledAt only AFTER the handler resolves (scheduler.ts:32-34),
    // so a REAL due row is still `handledAt: null` in the table for the whole time its own
    // handler is running. Unlike the fake `timer()` fixture (id 999, which never matches a
    // real row), this test hands the handler a Timer whose id genuinely IS the row sitting
    // in the table — the actual shape of a live tick. Without `ne(timers.id, t.id)`, the
    // re-arm's "others" query would find this still-pending row, conclude a successor
    // already exists, and skip creating one — the chain dies the instant Scheduler.tick
    // marks this row handled, since nothing else was ever queued.
    const ctx = makeCtx();
    const row = ctx.db.insert(schema.timers).values({
      kind: ALERT_TIMER, userId: '0', refId: 0, originGuildId: null, firesAt: ctx.now(),
    }).returning().get();
    const { sender } = capture();
    await alertSweepHandler(sender, ctx)({ ...row, handledAt: null });
    const pending = ctx.db.select().from(schema.timers)
      .where(and(eq(schema.timers.kind, ALERT_TIMER), isNull(schema.timers.handledAt))).all();
    // A fresh successor alongside the still-pending original: 2 rows, not 1 (suppressed)
    // and not 0. Proves self-exclusion, not merely "a row exists".
    expect(pending).toHaveLength(2);
    expect(pending.some((p) => p.id !== row.id)).toBe(true);
  });


  it('reserves the DM before sending and keeps uncertain care visible in the Hub', async () => {
    const ctx = makeCtx({ nowMs: ESCAPE_AT - ESCAPE_WARN_MS });
    seedAtRiskPlayer(ctx);
    const payloads: NotifyPayload[] = [];
    const statesAtSend: string[][] = [];
    const sender: Sender = {
      channelSend: async () => { throw new Error('must stay private'); },
      dmSend: async (_user, payload) => {
        payloads.push(payload);
        statesAtSend.push(ctx.db.select().from(schema.alertsSent).all().map(r => r.deliveryState));
        throw new Error('timed out after message submission');
      },
    };
    await Promise.all([alertSweepHandler(sender, ctx)(timer(ctx.now())), alertSweepHandler(sender, ctx)(timer(ctx.now()))]);
    expect(payloads).toHaveLength(1);
    expect(statesAtSend).toEqual([['uncertain', 'uncertain']]);
    expect(payloads[0]).toMatchObject({ enforceNonce: true, nonce: expect.stringMatching(/^[0-9a-f]{24}$/) });
    ctx.setNow(ctx.now() + SWEEP_MS);
    await alertSweepHandler(sender, ctx)(timer(ctx.now()));
    expect(payloads).toHaveLength(1);
    const rows = ctx.db.select().from(schema.alertsSent).all();
    expect(rows.map(r => [r.kind, r.deliveryState, r.attempts]).sort()).toEqual([
      ['escape', 'uncertain', 1], ['income_cap', 'uncertain', 1],
    ]);
    const hub = fakeCommand({ name: 'hub', user: 'u1' });
    await routeInteraction(ctx, testRegistry, hub.asInteraction());
    expect(JSON.stringify(hub.replies[0])).toContain('at risk of escaping');
    expect(JSON.stringify(hub.replies[0])).toContain('earnings hit the Visitor Center cap');
  });

  it.each(['opening', 'submitted'])('isolates in-flight alerts across an admin reset while %s', async stage => {
    const ctx = makeCtx({ nowMs: ESCAPE_AT - ESCAPE_WARN_MS });
    seedAtRiskPlayer(ctx);
    let sends = 0;
    const reset = () => {
      const old = ctx.db.select().from(schema.alertsSent).all();
      expect(old.length).toBeGreaterThan(0);
      adminReset(ctx, 'u1');
      // A new reservation with the same instant and keys must keep its own outcome.
      for (const row of old) {
        if (row.kind === 'income_cap') reserveCareDm(ctx, 'u1', [{ kind: row.kind, refId: row.refId, tier: row.tier, firedForMs: row.firedForMs }], ctx.now());
      }
    };
    const sender = clientSender({ rest: new EventEmitter(), users: { createDM: async () => {
      if (stage === 'opening') reset();
      return { id: 'synthetic-dm', client: { options: { allowedMentions: { parse: [] } } },
        send: async () => { sends++; if (stage === 'submitted') reset(); } };
    } } } as never);
    await alertSweepHandler(sender, ctx)(timer(ctx.now()));
    expect(sends).toBe(stage === 'opening' ? 0 : 1);
    expect(ctx.db.select().from(schema.alertsSent).all().map(r => r.deliveryState)).toEqual(['uncertain']);
  });

  it('retries a care DM after a transient eligibility read failure before submission', async () => {
    const ctx = makeCtx({ nowMs: ESCAPE_AT - ESCAPE_WARN_MS });
    seedAtRiskPlayer(ctx);
    let opens = 0;
    let submitted = 0;
    const sender = clientSender({ rest: new EventEmitter(), users: { createDM: async () => {
      if (++opens === 1) vi.spyOn(ctx.db.$client, 'prepare').mockImplementationOnce(() => {
        throw Object.assign(new Error('synthetic database lock'), { code: 'SQLITE_BUSY' });
      });
      return { id: 'synthetic-dm', client: { options: { allowedMentions: { parse: [] } } },
        send: async () => { submitted++; } };
    } } } as never);
    await alertSweepHandler(sender, ctx)(timer(ctx.now()));
    expect(submitted).toBe(0);
    expect(ctx.db.select().from(schema.alertsSent).all().map(r => r.deliveryState)).toEqual(['retryable', 'retryable']);
    ctx.setNow(ctx.now() + SWEEP_MS);
    await alertSweepHandler(sender, ctx)(timer(ctx.now()));
    expect(submitted).toBe(1);
    expect(ctx.db.select().from(schema.alertsSent).all().map(r => r.deliveryState)).toEqual(['delivered', 'delivered']);
  });

  it('recovers a locked delivery result while other parks can still send in the same sweep', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dw-care-outcome-'));
    const path = join(dir, 'test.db');
    const ctx = makeCtx({ db: createDb(path), nowMs: ESCAPE_AT - ESCAPE_WARN_MS });
    const other = createDb(path);
    try {
      seedAtRiskPlayer(ctx);
      seedAtRiskPlayer(ctx, 'u2');
      ctx.sleep = async () => { if (other.$client.inTransaction) other.$client.exec('ROLLBACK'); };
      ctx.db.$client.pragma('busy_timeout = 0');
      let opens = 0;
      let sends = 0;
      const sender = clientSender({ rest: new EventEmitter(), users: { createDM: async () => {
        if (++opens <= 2) other.$client.exec('BEGIN IMMEDIATE');
        return { id: 'synthetic-dm', client: { options: { allowedMentions: { parse: [] } } },
          send: async () => { sends++; } };
      } } } as never);
      const handler = alertSweepHandler(sender, ctx);
      await handler(timer(ctx.now()));
      expect(sends).toBe(0);
      expect(ctx.db.select().from(schema.alertsSent).all().map(r => r.deliveryState)).toEqual(['uncertain', 'uncertain', 'uncertain', 'uncertain']);
      ctx.setNow(ctx.now() + SWEEP_MS);
      seedAtRiskPlayer(ctx, 'u3');
      // The successor is installed, then finalization sees one more lock. It
      // clears in time for the other park to send during this same sweep.
      const transaction = ctx.db.transaction.bind(ctx.db);
      vi.spyOn(ctx.db, 'transaction').mockImplementationOnce(transaction).mockImplementationOnce(() => {
        throw Object.assign(new Error('temporary SQLite contention'), { code: 'SQLITE_BUSY' });
      });
      await handler(timer(ctx.now()));
      expect(sends).toBe(2);
      expect(ctx.db.select().from(schema.alertsSent).where(eq(schema.alertsSent.userId, 'u2')).all().map(r => r.deliveryState))
        .toEqual(['delivered', 'delivered']);
      await handler(timer(ctx.now()));
      expect(sends).toBe(3);
      expect(ctx.db.select().from(schema.alertsSent).where(eq(schema.alertsSent.userId, 'u1')).all().map(r => [r.attempts, r.deliveryState]))
        .toEqual([[2, 'delivered'], [2, 'delivered']]);
    } finally {
      other.$client.close();
      ctx.db.$client.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('records a care alert withheld during DM setup and can send it after the player unmutes', async () => {
    const ctx = makeCtx({ nowMs: ESCAPE_AT - ESCAPE_WARN_MS });
    seedAtRiskPlayer(ctx);
    let sends = 0;
    const sender: Sender = {
      channelSend: async () => {},
      dmSend: async (_user, _payload, maySend) => {
        ctx.db.update(schema.users).set({ alertsEnabled: false }).run();
        if (!maySend || maySend()) sends++;
      },
    };
    await alertSweepHandler(sender, ctx)(timer(ctx.now()));
    expect(sends).toBe(0);
    expect(ctx.db.select().from(schema.alertsSent).all().map(r => r.deliveryState)).toEqual(['muted', 'muted']);
    ctx.db.update(schema.users).set({ alertsEnabled: true }).run();
    ctx.setNow(ctx.now() + SWEEP_MS);
    const next = capture();
    await alertSweepHandler(next.sender, ctx)(timer(ctx.now()));
    expect(ctx.db.select().from(schema.alertsSent).all().map(r => r.deliveryState)).toEqual(['delivered', 'delivered']);
  });

  it.each([true, false])('bounds retries after DM setup fails (second attempt succeeds: %s)', async recovers => {
    const ctx = makeCtx({ nowMs: ESCAPE_AT - ESCAPE_WARN_MS });
    seedAtRiskPlayer(ctx);
    let opens = 0;
    let messages = 0;
    const sender = clientSender({ rest: new EventEmitter(), users: { createDM: async () => {
      opens++;
      if (opens === 1 || !recovers) throw Object.assign(new Error('temporary channel lookup failure'), { status: 503 });
      return { id: 'synthetic-dm', client: { options: { allowedMentions: { parse: [] } } }, send: async () => { messages++; } };
    } } } as never);
    const run = () => alertSweepHandler(sender, ctx)(timer(ctx.now()));
    await run();
    const statuses = () => ctx.db.select().from(schema.alertsSent).all().map(r => [r.deliveryState, r.attempts]);
    expect(statuses()).toEqual([['retryable', 1], ['retryable', 1]]);
    ctx.setNow(ctx.now() + SWEEP_MS - 1);
    await run();
    expect(opens).toBe(1);
    ctx.setNow(ctx.now() + 1);
    await run();
    const state = recovers ? 'delivered' : 'exhausted';
    expect(statuses()).toEqual([[state, 2], [state, 2]]);
    ctx.setNow(ctx.now() + SWEEP_MS);
    await run();
    expect(opens).toBe(2);
    expect(messages).toBe(recovers ? 1 : 0);
  });

  it.each([Object.assign(new Error('forbidden'), { status: 403 }), new TypeError('invalid setup')])('suppresses a rejected or unclassified DM setup (%s)', async error => {
    const ctx = makeCtx({ nowMs: ESCAPE_AT - ESCAPE_WARN_MS });
    seedAtRiskPlayer(ctx);
    let attempts = 0;
    const sender = clientSender({ users: { createDM: async () => {
      attempts++;
      throw error;
    } } } as never);
    await alertSweepHandler(sender, ctx)(timer(ctx.now()));
    ctx.setNow(ctx.now() + SWEEP_MS);
    await alertSweepHandler(sender, ctx)(timer(ctx.now()));
    expect(attempts).toBe(1);
    expect(ctx.db.select().from(schema.alertsSent).all().map(r => r.deliveryState)).toEqual(['blocked', 'blocked']);
  });

  it('re-arms even when every DM fails to send', async () => {
    const ctx = makeCtx({ nowMs: ESCAPE_AT - ESCAPE_WARN_MS });
    seedAtRiskPlayer(ctx);
    const sender: Sender = {
      channelSend: async () => { throw new Error('nope'); },
      dmSend: async () => { throw new Error('blocked'); },
    };
    await expect(alertSweepHandler(sender, ctx)(timer(ctx.now()))).resolves.toBeUndefined();
    const pending = ctx.db.select().from(schema.timers)
      .where(and(eq(schema.timers.kind, ALERT_TIMER), isNull(schema.timers.handledAt))).all();
    expect(pending).toHaveLength(1);
  });

  // One matching decor tile puts this dino at paddockFit 1.0 (the same fit fedTrike()
  // pins in tests/clock.test.ts) -> escapeAt 36h + GRACE_MS = 44h. See src/data/decor.ts's
  // ENRICHMENT_STEPS comment for the pinned reference values this fixture matches.
  const ESCAPE_AT_ENRICHED = 36 * 3_600_000 + GRACE_MS;

  it('decorating a warned dino does not earn a second heads-up', async () => {
    // Six hours of margin keeps the dino inside the 12h heads-up window both before and
    // after the second decor tile lands (the move below is only ~34 minutes).
    const ctx = makeCtx({ nowMs: ESCAPE_AT_ENRICHED - 6 * 3_600_000 });
    ctx.db.insert(schema.users).values({ discordId: 'u1', lastCollectAt: 0, createdAt: 0 }).run();
    const lot = ctx.db.insert(schema.lots)
      .values({ userId: 'u1', type: 'paddock', kind: 'herbivore_paddock', name: 'p', decor: ['palm_tree'] })
      .returning().get();
    ctx.db.insert(schema.dinos).values({
      userId: 'u1', lotId: lot.id, speciesId: 'triceratops', hunger: 100, lastFedAt: 0, hatchedAt: 0,
    }).run();
    const { dms, sender } = capture();
    const handler = alertSweepHandler(sender, ctx);
    await handler(timer(ctx.now()));
    expect(dms).toHaveLength(1);
    // A second matching tile: matchedKindCount 1 -> 2, enrichmentMult 1.0 -> 1.05 (one
    // rung, a ~34-minute move per src/data/decor.ts's ENRICHMENT_STEPS comment: 44.000h ->
    // 44.571h). Well inside ALERT_INSTANT_EPSILON_MS, so this must not earn a second DM.
    ctx.db.update(schema.lots).set({ decor: ['palm_tree', 'fern'] })
      .where(eq(schema.lots.id, lot.id)).run();
    await handler(timer(ctx.now()));
    expect(dms).toHaveLength(1);
  });

  it('an instant that moves beyond the epsilon still earns exactly one fresh warning', async () => {
    // Six hours of margin (rather than sitting exactly on the boundary, as ESCAPE_AT -
    // ESCAPE_WARN_MS does elsewhere in this file) keeps the dino inside the 12h window
    // both before and after the three-hour shift below.
    const ctx = makeCtx({ nowMs: ESCAPE_AT - 6 * 3_600_000 });
    seedAtRiskPlayer(ctx);
    const { dms, sender } = capture();
    const handler = alertSweepHandler(sender, ctx);
    await handler(timer(ctx.now()));
    expect(dms).toHaveLength(1);
    // A three-hour move: past ALERT_INSTANT_EPSILON_MS, so the player is warned about the
    // new instant -- the behaviour the firedForMs comparison exists to provide.
    ctx.db.update(schema.dinos).set({ lastFedAt: 3 * 3_600_000 })
      .where(eq(schema.dinos.userId, 'u1')).run();
    await handler(timer(ctx.now()));
    expect(dms).toHaveLength(2);
    await handler(timer(ctx.now()));
    expect(dms).toHaveLength(2);
  });
});

describe('season-ending nudge', () => {
  const DAY = 86_400_000;
  const S1 = 690 * 30 * DAY;   // season 1, day 1 (SEASON_EPOCH is 690)

  // A park with a lot and no dinos: clears the sweep's lots guard, trips neither of the
  // two existing detectors, so the only alert that can fire here is the season one.
  function seedQuietPark(ctx: ReturnType<typeof makeCtx>, id = 'u1') {
    ctx.config.modules.daily = true;
    ctx.db.insert(schema.users).values({ discordId: id, lastCollectAt: 0, createdAt: 0 }).run();
    ctx.db.insert(schema.lots)
      .values({ userId: id, type: 'paddock', kind: 'herbivore_paddock', name: 'p' }).run();
  }

  const sweep = async (ctx: ReturnType<typeof makeCtx>, sender: Sender) =>
    alertSweepHandler(sender, ctx)(timer(ctx.now()));

  it('fires once in the final window for a player holding unclaimed rungs', async () => {
    const ctx = makeCtx(); ctx.setNow(S1);
    const { dms, sender } = capture();
    seedQuietPark(ctx);
    rollSeason(ctx, 'u1');
    track(ctx, 'u1', 'expeditions_claimed', 10);   // 50 = rung 1, unclaimed
    ctx.setNow(S1 + 28 * DAY);                     // 2 days left
    await sweep(ctx, sender);
    expect(dms).toHaveLength(1);
    expect(JSON.stringify(dms[0].payload)).toContain('Season');
    // A second sweep, 3 hours later — past ALERT_INSTANT_EPSILON_MS (2h) but still inside
    // the 3-day window — must not re-send: firedForMs is the season's END instant, which
    // depends only on view.index/SEASON_DAYS, never on `now`, so it recomputes identical
    // on both sweeps. A now-anchored firedForMs would record values 3h apart, exceed the
    // epsilon, and re-fire here — this is what makes that bug observable rather than
    // masked by two sweeps sharing one unchanged `now`.
    ctx.setNow(S1 + 28 * DAY + 3 * 3_600_000);
    await sweep(ctx, sender);
    expect(dms).toHaveLength(1);
  });

  it.each([[true, false, '/season'], [false, true, '/hub'], [false, false, null]] as const)(
    'sends a season reminder only with a working claim route (daily=%s hub=%s)', async (daily, hub, command) => {
      const ctx = makeCtx({ nowMs: S1 });
      seedQuietPark(ctx);
      rollSeason(ctx, 'u1'); track(ctx, 'u1', 'expeditions_claimed', 10);
      ctx.setNow(S1 + 28 * DAY);
      Object.assign(ctx.config.modules, { daily, hub });
      const { sender, dms } = capture();
      await sweep(ctx, sender);
      expect(dms).toHaveLength(command ? 1 : 0);
      expect(ctx.db.select().from(schema.alertsSent).all()).toHaveLength(command ? 1 : 0);
      if (command) expect(JSON.stringify(dms[0].payload)).toContain(`**${command}** to claim`);
    });

  it.each([false, true])('rechecks a season reward after DM setup and preserves an unrelated warning (mixed=%s)', async mixed => {
    const ctx = makeCtx({ nowMs: S1 });
    seedQuietPark(ctx);
    rollSeason(ctx, 'u1'); track(ctx, 'u1', 'expeditions_claimed', 10);
    ctx.setNow(S1 + 28 * DAY);
    if (mixed) {
      const lot = ctx.db.select().from(schema.lots).get()!;
      ctx.db.insert(schema.dinos).values({ userId: 'u1', speciesId: 'triceratops', lotId: lot.id,
        hunger: 100, lastFedAt: ctx.now() - ESCAPE_AT + ESCAPE_WARN_MS, hatchedAt: 0 }).run();
    }
    Object.assign(ctx.config.modules, { daily: false, hub: true });
    const messages: unknown[] = [];
    let opened = 0;
    const sender = clientSender({ rest: new EventEmitter(), users: { createDM: async () => {
      if (++opened === 1) {
        trackSeasonAction(ctx, 'u1', 'expeditions_claimed', 40, 'explore');
        expect(claimSeason(ctx, 'u1').claimed).toHaveLength(1);
      }
      return { id: 'synthetic-dm', client: { options: { allowedMentions: { parse: [] } } },
        send: async (p: { body?: unknown }) => { messages.push(p.body ?? p); } };
    } } } as never);
    await sweep(ctx, sender);
    expect(messages).toHaveLength(mixed ? 1 : 0);
    expect(JSON.stringify(messages)).not.toContain('reward(s) unclaimed');
    if (mixed) expect(JSON.stringify(messages)).toContain('Unsettled dinos');
    expect(ctx.db.select().from(schema.alertsSent).where(eq(schema.alertsSent.kind, 'season_end')).get()?.deliveryState).toBe('obsolete');
    await sweep(ctx, sender);
    expect(messages).toHaveLength(mixed ? 1 : 0);
  });

  it('checks the park, consent and season under one lock and releases it before Discord submission', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dw-care-preflight-'));
    const path = join(dir, 'test.db');
    const ctx = makeCtx({ db: createDb(path), nowMs: S1 + 28 * DAY });
    const other = createDb(path);
    try {
      seedQuietPark(ctx); rollSeason(ctx, 'u1'); track(ctx, 'u1', 'expeditions_claimed', 10);
      other.$client.pragma('busy_timeout = 0');
      let writeError: unknown;
      let submitted = 0;
      const mute = () => other.update(schema.users).set({ alertsEnabled: false }).run();
      const now = ctx.now;
      const sender = clientSender({ rest: new EventEmitter(), users: { createDM: async () => {
        vi.spyOn(ctx, 'now').mockImplementationOnce(() => {
          try { mute(); } catch (error) { writeError = error; }
          return now();
        });
        return { id: 'synthetic-dm', client: { options: { allowedMentions: { parse: [] } } },
          send: async () => { mute(); submitted++; } };
      } } } as never);
      await sweep(ctx, sender);
      expect(writeError).toMatchObject({ code: 'SQLITE_BUSY' });
      expect(submitted).toBe(1);
      expect(other.select().from(schema.users).get()?.alertsEnabled).toBe(false);
    } finally {
      other.$client.close();
      ctx.db.$client.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('updates a season-only reminder if another reward unlocks while opening the DM', async () => {
    const ctx = makeCtx({ nowMs: S1 + 28 * DAY });
    seedQuietPark(ctx);
    rollSeason(ctx, 'u1');
    track(ctx, 'u1', 'expeditions_claimed', 10);
    const messages: unknown[] = [];
    let opens = 0;
    const sender = clientSender({ rest: new EventEmitter(), users: { createDM: async () => {
      if (++opens === 1) trackSeasonAction(ctx, 'u1', 'expeditions_claimed', 40, 'explore');
      return { id: 'synthetic-dm', client: { options: { allowedMentions: { parse: [] } } },
        send: async (p: { body?: unknown }) => { messages.push(p.body ?? p); } };
    } } } as never);
    await sweep(ctx, sender);
    expect(opens).toBe(2);
    expect(messages).toHaveLength(1);
    const count = claimSeason(ctx, 'u1').claimed.length;
    expect(count).toBeGreaterThan(1);
    expect(JSON.stringify(messages)).toContain(`${count} reward(s) unclaimed`);
  });

  it('delivers the last escape warning if the season count changes during both DM setups', async () => {
    const ctx = makeCtx({ nowMs: S1 + 28 * DAY });
    seedQuietPark(ctx);
    rollSeason(ctx, 'u1'); track(ctx, 'u1', 'expeditions_claimed', 10);
    const lot = ctx.db.select().from(schema.lots).get()!;
    ctx.db.insert(schema.dinos).values({ userId: 'u1', speciesId: 'triceratops', lotId: lot.id,
      hunger: 100, lastFedAt: ctx.now() - ESCAPE_AT + 60_000, hatchedAt: 0 }).run();
    let opens = 0;
    const messages: unknown[] = [];
    const sender = clientSender({ rest: new EventEmitter(), users: { createDM: async () => {
      if (++opens <= 2) trackSeasonAction(ctx, 'u1', 'expeditions_claimed', 20);
      return { id: 'synthetic-dm', client: { options: { allowedMentions: { parse: [] } } },
        send: async (p: { body?: unknown }) => { messages.push(p.body ?? p); } };
    } } } as never);
    await sweep(ctx, sender);
    expect(opens).toBe(3);
    expect(messages).toHaveLength(1);
    expect(JSON.stringify(messages)).toContain('Unsettled dinos');
    expect(JSON.stringify(messages)).not.toContain('reward(s) unclaimed');
    expect(ctx.db.select().from(schema.alertsSent).where(eq(schema.alertsSent.tier, 'last_call')).get()?.deliveryState).toBe('delivered');
  });

  it('preserves the last care attempt when a seasonal claim disappears during retry', async () => {
    const ctx = makeCtx({ nowMs: S1 + 28 * DAY });
    seedQuietPark(ctx);
    rollSeason(ctx, 'u1'); track(ctx, 'u1', 'expeditions_claimed', 10);
    const lot = ctx.db.select().from(schema.lots).get()!;
    ctx.db.insert(schema.dinos).values({ userId: 'u1', speciesId: 'triceratops', lotId: lot.id,
      hunger: 100, lastFedAt: ctx.now() - ESCAPE_AT + ESCAPE_WARN_MS, hatchedAt: 0 }).run();
    let opens = 0;
    const sender = clientSender({ rest: new EventEmitter(), users: { createDM: async () => {
      opens++;
      if (opens !== 2) throw Object.assign(new Error('temporary setup failure'), { status: 503 });
      claimSeason(ctx, 'u1');
      return { id: 'synthetic-dm', client: { options: { allowedMentions: { parse: [] } } },
        send: async () => { throw new Error('unexpected submission'); } };
    } } } as never);
    await sweep(ctx, sender);
    ctx.setNow(ctx.now() + SWEEP_MS);
    await sweep(ctx, sender);
    expect(ctx.db.select().from(schema.alertsSent).where(eq(schema.alertsSent.kind, 'escape')).get())
      .toMatchObject({ attempts: 2, deliveryState: 'exhausted' });
    ctx.setNow(ctx.now() + SWEEP_MS);
    await sweep(ctx, sender);
    expect(opens).toBe(3);
  });

  it('keeps a claimable season visible after an uncertain DM', async () => {
    const ctx = makeCtx({ nowMs: S1 });
    seedQuietPark(ctx);
    rollSeason(ctx, 'u1');
    track(ctx, 'u1', 'expeditions_claimed', 10);
    ctx.setNow(S1 + 28 * DAY);
    let sends = 0;
    const sender = capture().sender;
    sender.dmSend = async () => { sends++; throw new Error('unknown delivery'); };
    await sweep(ctx, sender);
    await sweep(ctx, sender);
    expect(sends).toBe(1);
    expect(ctx.db.select().from(schema.alertsSent).get()).toMatchObject({ kind: 'season_end', deliveryState: 'uncertain' });
    const hub = fakeCommand({ name: 'hub', user: 'u1' });
    await routeInteraction(ctx, testRegistry, hub.asInteraction());
    expect(JSON.stringify(hub.replies[0])).toContain('season reward unclaimed');
  });

  it('does not fire when nothing is claimable', async () => {
    const ctx = makeCtx(); ctx.setNow(S1);
    const { dms, sender } = capture();
    seedQuietPark(ctx);
    rollSeason(ctx, 'u1');
    ctx.setNow(S1 + 28 * DAY);
    await sweep(ctx, sender);
    expect(dms).toHaveLength(0);
  });

  it('does not fire outside the final window', async () => {
    const ctx = makeCtx(); ctx.setNow(S1);
    const { dms, sender } = capture();
    seedQuietPark(ctx);
    rollSeason(ctx, 'u1');
    track(ctx, 'u1', 'expeditions_claimed', 10);
    ctx.setNow(S1 + 10 * DAY);                     // 20 days left
    await sweep(ctx, sender);
    expect(dms).toHaveLength(0);
  });
});
