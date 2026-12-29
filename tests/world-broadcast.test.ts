import { describe, it, expect, vi } from 'vitest';
import { ChannelType, Client, MessageFlags, type TextChannel, type MessagePayload } from 'discord.js';
import { logger } from '../src/core/logger.js';
import { clientSender } from '../src/core/notify.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { createDb } from '../src/core/db/index.js';
import { fakeCommand, makeCtx, testRegistry } from './harness.js';
import { routeInteraction } from '../src/core/router.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import { schema } from '../src/core/db/index.js';
import { armAlertSweep } from '../src/modules/park/alert-sweep.js';
import { registerWorldBroadcast, worldBroadcastHandler, armWorldBroadcast, WORLD_TIMER } from '../src/modules/world/broadcast.js';

const DAY = 86_400_000;

function fakeSender() {
  const channel: Array<{ channelId: string; payload: unknown; guildId: string }> = [];
  const dm: Array<{ userId: string; payload: unknown }> = [];
  return {
    channel, dm,
    channelSend: async (channelId: string, payload: unknown, guildId: string) => { channel.push({ channelId, payload, guildId }); },
    dmSend: async (userId: string, payload: unknown) => { dm.push({ userId, payload }); },
  };
}

describe('the world broadcast', () => {
  it.each([true, false])('keeps manual checks private with scheduled news set to %s', async enabled => {
    const ctx = makeCtx({ nowMs: 13 * DAY + 12_000 });
    try {
      Object.assign(ctx.config.modules, { world: true, daily: true });
      ctx.db.insert(schema.guildSettings).values({ guildId: 'g', notifyChannelId: 'c', worldBroadcast: enabled }).run();
      const sender = fakeSender();
      const tick = worldBroadcastHandler(sender, ctx);
      const timer = { id: 1, kind: WORLD_TIMER, userId: '0', refId: 0, originGuildId: null, firesAt: 13 * DAY, handledAt: null };
      const eventCard = (payload: unknown) => (payload as { embeds: { toJSON(): unknown }[] }).embeds[0].toJSON();
      const read = async (user: string) => {
        const cmd = fakeCommand({ name: 'world', user, guild: 'g', createdTimestamp: ctx.now() });
        await routeInteraction(ctx, testRegistry, cmd.asInteraction(), dailyRouterHooks);
        expect(cmd.deferOpts).toHaveLength(0);
        expect(cmd.replies).toHaveLength(1);
        expect(cmd.replies[0]).toMatchObject({
          flags: MessageFlags.Ephemeral, embeds: [expect.anything()], files: [expect.anything()],
        });
        return eventCard(cmd.replies[0]);
      };

      const event = await read('first');
      expect(ctx.db.select().from(schema.guildSettings).get()?.worldNewsAttemptDay).toBeNull();
      await tick(timer);
      expect(await read('second')).toEqual(event);
      await tick(timer);
      expect(await read('third')).toEqual(event);
      expect(sender.channel).toHaveLength(enabled ? 1 : 0);
      if (enabled) {
        const post = sender.channel[0];
        expect(post).toMatchObject({ channelId: 'c', guildId: 'g', payload: { files: [expect.anything()] } });
        expect(post.payload).not.toHaveProperty('flags');
        expect(eventCard(post.payload)).toEqual(event);
      }
      expect(sender.dm).toHaveLength(0);
      expect(ctx.db.select().from(schema.users).all()).toHaveLength(0);
    } finally {
      ctx.db.$client.close();
    }
  });

  it('keeps an opted-in server quiet across a World pause and resumes with only the current day', async () => {
    const ctx = makeCtx();
    const sender = fakeSender();
    ctx.db.insert(schema.guildSettings).values({ guildId: 'g', notifyChannelId: 'c', worldBroadcast: true }).run();
    armWorldBroadcast(ctx);
    expect(ctx.db.select().from(schema.timers).all()).toEqual([]);
    ctx.config.modules.world = true;
    armWorldBroadcast(ctx);
    const paused = makeCtx({ db: ctx.db, nowMs: 10 * DAY });
    paused.config.modules.world = false;
    registerWorldBroadcast(paused, sender);
    armWorldBroadcast(paused);
    expect(await paused.scheduler.tick(paused.now())).toBe(0);
    expect(sender.channel).toHaveLength(0);
    expect(paused.db.select().from(schema.timers).all()).toMatchObject([{ firesAt: DAY, handledAt: null }]);
    expect(paused.db.select().from(schema.guildSettings).get()?.worldNewsAttemptDay).toBe(null);
    const resumed = makeCtx({ db: ctx.db, nowMs: 11 * DAY });
    resumed.config.modules.world = true;
    registerWorldBroadcast(resumed, sender);
    armWorldBroadcast(resumed);
    expect(await resumed.scheduler.tick(resumed.now())).toBe(1);
    expect(await resumed.scheduler.tick(resumed.now())).toBe(0);
    expect(sender.channel).toHaveLength(1);
    expect(resumed.db.select().from(schema.guildSettings).get()?.worldNewsAttemptDay).toBe(11);
    expect(resumed.db.select().from(schema.timers).all().filter(t => t.handledAt === null).map(t => t.firesAt)).toEqual([12 * DAY]);
  });
  it('can boot already-armed recurring timers while another connection holds the writer lock', () => {
    const dir = mkdtempSync(join(tmpdir(), 'recurring-boot-test-'));
    const file = join(dir, 'game.db');
    const db = createDb(file), other = createDb(file);
    try {
      const ctx = makeCtx({ db });
      ctx.config.modules.park = true;
      ctx.config.modules.world = true;
      armWorldBroadcast(ctx);
      armAlertSweep(ctx);
      db.$client.pragma('busy_timeout=0');
      other.transaction(() => {
        armWorldBroadcast(ctx);
        armAlertSweep(ctx);
      }, { behavior: 'immediate' });
      expect(db.select().from(schema.timers).all()).toHaveLength(2);
    } finally {
      other.$client.close(); db.$client.close(); rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([false, true])('recovers a blocked successor on the next tick without reclaiming a delivery (blocked release: %s)', async blocked => {
    const ctx = makeCtx({ nowMs: 5 * DAY });
    const sender = fakeSender();
    ctx.db.insert(schema.guildSettings).values({ guildId: 'g1', notifyChannelId: 'c1', worldBroadcast: true }).run();
    ctx.config.modules.world = true;
    registerWorldBroadcast(ctx, sender);
    armWorldBroadcast(ctx);
    ctx.setNow(6 * DAY);
    ctx.db.$client.exec("CREATE TRIGGER unavailable BEFORE INSERT ON timers BEGIN SELECT RAISE(ABORT, 'simulated'); END");
    if (blocked) ctx.db.$client.exec("CREATE TRIGGER stuck BEFORE DELETE ON timer_runs BEGIN SELECT RAISE(ABORT, 'busy'); END");
    for (let n = 0; n < (blocked ? 1 : 2); n++) {
      expect(await ctx.scheduler.tick(ctx.now())).toBe(0);
      expect(sender.channel).toHaveLength(0);
      ctx.setNow(ctx.now() + 30000);
    }
    ctx.db.$client.exec('DROP TRIGGER unavailable');
    if (blocked) ctx.db.$client.exec('DROP TRIGGER stuck');
    expect(await ctx.scheduler.tick(ctx.now())).toBe(1);
    expect(ctx.db.select().from(schema.timerRuns).all()).toEqual([]);
    expect(await ctx.scheduler.tick(ctx.now())).toBe(0);
    expect(sender.channel).toHaveLength(1);
    expect(ctx.db.select().from(schema.timers).all().filter(row => row.handledAt === null).map(row => row.firesAt)).toEqual([7 * DAY]);
  });

  it('posts only to guilds that opted in AND have a channel', async () => {
    const ctx = makeCtx({ nowMs: 5 * DAY });
    ctx.db.insert(schema.guildSettings).values([
      { guildId: 'g-in',      notifyChannelId: 'c1',  worldBroadcast: true },
      { guildId: 'g-out',     notifyChannelId: 'c2',  worldBroadcast: false },
      { guildId: 'g-nochan',  notifyChannelId: null,  worldBroadcast: true },
    ]).run();
    const s = fakeSender();
    await worldBroadcastHandler(s, ctx)({ id: 1, kind: WORLD_TIMER, userId: '0', refId: 0, originGuildId: null, firesAt: 5 * DAY, handledAt: null });
    expect(s.channel).toEqual([{ channelId: 'c1', guildId: 'g-in', payload: expect.any(Object) }]);
  });

  it('keeps one worker on a news timer until its last server is done', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dw-news-'));
    const file = join(dir, 'game.db');
    const now = 5 * DAY;
    const a = makeCtx({ db: createDb(file), nowMs: now });
    const b = makeCtx({ db: createDb(file), nowMs: now });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const sends: string[] = [];
    let running: Promise<number> | undefined;
    try {
      for (const ctx of [a, b]) {
        ctx.config.modules.world = true;
        registerWorldBroadcast(ctx, { ...fakeSender(), channelSend: async () => {
          sends.push(ctx === a ? 'a' : 'b');
          if (sends.length === 1) await gate;
        } });
      }
      a.db.insert(schema.guildSettings).values(['g1', 'g2'].map(guildId => ({
        guildId, notifyChannelId: guildId, worldBroadcast: true,
      }))).run();
      a.scheduler.enqueue({ kind: WORLD_TIMER, userId: '0', refId: 0, originGuildId: null, firesAt: now });
      running = a.scheduler.tick(now, 0);
      expect(sends).toEqual(['a']);
      expect(await b.scheduler.tick(now + 1, 0)).toBe(0);
      expect(sends).toEqual(['a']);
      // The original worker keeps ticking even when Discord is slow.
      for (const elapsed of [30_000, 60_000, 90_000, 120_000]) {
        await a.scheduler.tick(now + elapsed, elapsed);
        expect(await b.scheduler.tick(now + elapsed, elapsed)).toBe(0);
      }
      expect(b.db.select().from(schema.timers).all().filter(t => t.handledAt === null)).toHaveLength(2);
      release();
      expect(await running).toBe(1);
      expect(sends).toEqual(['a', 'a']);
      expect(b.db.select().from(schema.timers).all().filter(t => t.handledAt === null)).toHaveLength(1);
    } finally {
      release();
      await running;
      b.db.$client.close();
      a.db.$client.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fences a stalled owner after takeover without retrying its reserved server', async () => {
    const now = 5 * DAY;
    const a = makeCtx({ nowMs: now });
    const b = makeCtx({ db: a.db, nowMs: now });
    const sends: string[] = [];
    const gates = [0, 1].map(() => {
      let resolve!: () => void;
      const promise = new Promise<void>(done => { resolve = done; });
      return { promise, resolve };
    });
    const pending: Promise<number>[] = [];
    try {
      for (const ctx of [a, b]) {
        ctx.config.modules.world = true;
        registerWorldBroadcast(ctx, { ...fakeSender(), channelSend: async channel => {
          sends.push((ctx === a ? 'a-' : 'b-') + channel);
          await gates[sends.length - 1]?.promise;
        } });
      }
      a.db.insert(schema.guildSettings).values(['g1', 'g2', 'g3'].map(guildId => ({
        guildId, notifyChannelId: guildId, worldBroadcast: true,
      }))).run();
      a.scheduler.enqueue({ kind: WORLD_TIMER, userId: '0', refId: 0, originGuildId: null, firesAt: now });
      pending.push(a.scheduler.tick(now, 0));
      expect(await b.scheduler.tick(now + 300_000, 0)).toBe(0);
      expect(await b.scheduler.tick(now + 1, 89_999)).toBe(0);
      pending.push(b.scheduler.tick(now + 2, 90_000));
      expect(sends).toEqual(['a-g1', 'b-g2']);
      gates[0].resolve();
      expect(await pending[0]).toBe(0);
      expect(sends).toEqual(['a-g1', 'b-g2']);
      expect(a.db.select().from(schema.timers).all().every(t => t.handledAt === null)).toBe(true);
      gates[1].resolve();
      expect(await pending[1]).toBe(1);
      expect(sends).toEqual(['a-g1', 'b-g2', 'b-g3']);
      expect(a.db.select().from(schema.timers).all().filter(t => t.handledAt === null)).toHaveLength(1);
    } finally {
      for (const gate of gates) gate.resolve();
      await Promise.all(pending);
      a.db.$client.close();
    }
  });

  it('keeps a failed completion visible without repeating news or blocking tomorrow', async () => {
    const ctx = makeCtx({ nowMs: 5 * DAY });
    const sender = fakeSender();
    try {
      ctx.config.modules.world = true;
      registerWorldBroadcast(ctx, sender);
      armWorldBroadcast(ctx);
      ctx.db.insert(schema.guildSettings).values({ guildId: 'g', notifyChannelId: 'c', worldBroadcast: true }).run();
      ctx.setNow(6 * DAY);
      ctx.db.$client.exec("CREATE TRIGGER busy BEFORE UPDATE OF handled_at_ms ON timers BEGIN SELECT RAISE(ABORT, 'busy'); END");
      expect(await ctx.scheduler.tick(ctx.now())).toBe(0);
      expect(sender.channel).toHaveLength(1);
      ctx.db.$client.exec('DROP TRIGGER busy');
      expect(await ctx.scheduler.tick(ctx.now() + 30_000)).toBe(0);
      expect(sender.channel).toHaveLength(1);
      expect(ctx.db.select().from(schema.timerRuns).all()).toEqual([]);
      expect(ctx.db.select().from(schema.timers).all().filter(t => t.handledAt === null).map(t => t.firesAt))
        .toEqual([6 * DAY, 7 * DAY]);
      ctx.setNow(7 * DAY);
      expect(await ctx.scheduler.tick(ctx.now())).toBe(1);
      expect(sender.channel).toHaveLength(2);
    } finally { ctx.db.$client.close(); }
  });

  it.each([false, true])('keeps midnight pending when the clock moves back (during writer wait: %s)', async delayed => {
    const ctx = makeCtx({ nowMs: 6 * DAY - 1 });
    const sender = fakeSender();
    try {
      ctx.config.modules.world = true;
      registerWorldBroadcast(ctx, sender);
      armWorldBroadcast(ctx);
      ctx.db.insert(schema.guildSettings).values({ guildId: 'g', notifyChannelId: 'c', worldBroadcast: true }).run();
      const clock = vi.spyOn(ctx, 'now');
      if (delayed) clock.mockReturnValueOnce(6 * DAY);
      try { expect(await ctx.scheduler.tick(6 * DAY)).toBe(0); }
      finally { clock.mockRestore(); }
      expect(sender.channel).toHaveLength(0);
      ctx.setNow(6 * DAY);
      expect(await ctx.scheduler.tick(ctx.now())).toBe(1);
      expect(sender.channel).toHaveLength(1);
      expect(ctx.db.select().from(schema.timers).all().filter(t => t.handledAt === null).map(t => t.firesAt))
        .toEqual([7 * DAY]);
    } finally { ctx.db.$client.close(); }
  });

  it('queues today on a midnight delay when only a distant future timer exists', async () => {
    const ctx = makeCtx({ nowMs: 6 * DAY });
    const sender = fakeSender();
    try {
      ctx.config.modules.world = true;
      registerWorldBroadcast(ctx, sender);
      for (const day of [5, 8]) {
        ctx.scheduler.enqueue({ kind: WORLD_TIMER, userId: '0', refId: 0, originGuildId: null, firesAt: day * DAY });
      }
      const clock = vi.spyOn(ctx, 'now').mockReturnValueOnce(6 * DAY - 1);
      try { expect(await ctx.scheduler.tick(6 * DAY - 1)).toBe(1); }
      finally { clock.mockRestore(); }
      expect(await ctx.scheduler.tick(ctx.now())).toBe(1);
      const pending = ctx.db.select().from(schema.timers).all().filter(t => t.handledAt === null);
      expect(pending.map(t => t.firesAt).sort()).toEqual([7 * DAY, 8 * DAY]);
    } finally { ctx.db.$client.close(); }
  });

  it('does not recreate midnight if a different news timer completed it during a pause', async () => {
    const ctx = makeCtx({ nowMs: 6 * DAY + 1 });
    const sender = fakeSender();
    ctx.config.modules.world = true;
    registerWorldBroadcast(ctx, sender);
    for (const day of [5, 6]) {
      ctx.scheduler.enqueue({ kind: WORLD_TIMER, userId: '0', refId: 0, originGuildId: null, firesAt: day * DAY });
    }
    const [prior, midnight] = ctx.db.select().from(schema.timers).all();
    try {
      // The earlier handler still owns its separate timer. The other run
      // finished while it waited for the writer and armed tomorrow's news.
      await worldBroadcastHandler(sender, ctx)(midnight);
      ctx.db.update(schema.timers).set({ handledAt: ctx.now() }).where(eq(schema.timers.id, midnight.id)).run();
      ctx.db.insert(schema.guildSettings).values({ guildId: 'new', notifyChannelId: 'c', worldBroadcast: true }).run();
      const clock = vi.spyOn(ctx, 'now').mockReturnValueOnce(6 * DAY - 1);
      try { expect(await ctx.scheduler.tick(6 * DAY - 1)).toBe(1); }
      finally { clock.mockRestore(); }
      expect(ctx.db.select().from(schema.timers).where(eq(schema.timers.id, prior.id)).get()?.handledAt).toBe(6 * DAY - 1);
      expect(await ctx.scheduler.tick(ctx.now())).toBe(0);
      expect(sender.channel).toHaveLength(0);
      expect(ctx.db.select().from(schema.timers).all().filter(t => t.handledAt === null).map(t => t.firesAt))
        .toEqual([7 * DAY]);
    } finally { ctx.db.$client.close(); }
  });

  it('does not arm the prior day’s successor if ownership changed across midnight', async () => {
    const a = makeCtx({ nowMs: 6 * DAY - 1 });
    const b = makeCtx({ db: a.db, nowMs: 6 * DAY + 90_000 });
    const sender = fakeSender();
    for (const ctx of [a, b]) {
      ctx.config.modules.world = true;
      registerWorldBroadcast(ctx, sender);
    }
    const ticks: Promise<number>[] = [];
    a.scheduler.enqueue({ kind: WORLD_TIMER, userId: '0', refId: 0, originGuildId: null, firesAt: 5 * DAY });
    // Pause A after its day sample. B can observe and replace the run before A enters the writer.
    const clock = vi.spyOn(a, 'now').mockImplementationOnce(() => {
      ticks.push(b.scheduler.tick(6 * DAY, 0), b.scheduler.tick(b.now(), 90_000));
      return 6 * DAY - 1;
    });
    try {
      expect(await a.scheduler.tick(6 * DAY - 1, 0)).toBe(0);
      expect(await Promise.all(ticks)).toEqual([0, 1]);
      expect(a.db.select().from(schema.timers).all().filter(t => t.handledAt === null).map(t => t.firesAt))
        .toEqual([7 * DAY]);
      a.db.insert(schema.guildSettings).values({ guildId: 'late', notifyChannelId: 'c', worldBroadcast: true }).run();
      expect(await b.scheduler.tick(b.now(), 120_000)).toBe(0);
      expect(sender.channel).toHaveLength(0);
    } finally {
      clock.mockRestore();
      await Promise.all(ticks);
      a.db.$client.close();
    }
  });

  it('recovers an abandoned run after restart without waiting for the wall clock to catch up', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dw-news-restart-'));
    const file = join(dir, 'game.db');
    const now = 5 * DAY;
    const old = makeCtx({ db: createDb(file), nowMs: now });
    try {
      old.db.insert(schema.guildSettings).values({ guildId: 'g', notifyChannelId: 'c', worldBroadcast: true }).run();
      old.scheduler.enqueue({ kind: WORLD_TIMER, userId: '0', refId: 0, originGuildId: null, firesAt: now });
      const timer = old.db.select().from(schema.timers).get()!;
      // Process stopped after claiming the job, before reserving any delivery.
      old.db.insert(schema.timerRuns).values({ slot: `${WORLD_TIMER}:${timer.id}`, timerId: timer.id }).run();
      old.db.$client.close();
      const restarted = makeCtx({ db: createDb(file), nowMs: now + 10 });
      try {
        restarted.config.modules.world = true;
        const sender = fakeSender();
        registerWorldBroadcast(restarted, sender);
        expect(await restarted.scheduler.tick(now + 10, 0)).toBe(0);
        expect(await restarted.scheduler.tick(now + 5, 89_999)).toBe(0);
        expect(sender.channel).toHaveLength(0);
        expect(await restarted.scheduler.tick(now + 5, 90_000)).toBe(1);
        expect(sender.channel).toHaveLength(1);
        expect(restarted.db.select().from(schema.timerRuns).all()).toHaveLength(0);
        expect(await restarted.scheduler.tick(now + 10, 120_000)).toBe(0);
      } finally { restarted.db.$client.close(); }
    } finally {
      if (old.db.$client.open) old.db.$client.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reserves each server once across two connections, delayed acknowledgement and restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'world-news-test-'));
    const file = join(dir, 'game.db');
    const db = createDb(file);
    const other = createDb(file);
    try {
      const first = makeCtx({ db, nowMs: 5 * DAY });
      const second = makeCtx({ db: other, nowMs: 5 * DAY });
      db.insert(schema.guildSettings).values(['g1', 'g2'].map(id => ({
        guildId: id, notifyChannelId: id, worldBroadcast: true,
      }))).run();
      const calls: Array<{ channel: string; nonce?: string; enforceNonce?: boolean }> = [];
      let finish!: () => void;
      const gate = new Promise<void>(resolve => { finish = resolve; });
      const sender = { ...fakeSender(), channelSend: async (channel: string, payload: unknown) => {
        calls.push({ channel, ...payload as { nonce: string; enforceNonce: boolean } });
        if (calls.length === 1) { await gate; throw new Error('lost acknowledgement'); }
      } };
      first.scheduler.enqueue({ kind: WORLD_TIMER, userId: '0', refId: 0, originGuildId: null, firesAt: first.now() });
      for (const c of [first, second]) c.scheduler.register(WORLD_TIMER, worldBroadcastHandler(sender, c));
      const inFlight = first.scheduler.tick(first.now());
      await second.scheduler.tick(second.now());
      finish();
      await inFlight;
      expect(calls.map(c => c.channel).sort()).toEqual(['g1', 'g2']);
      expect(new Set(calls.map(c => c.nonce)).size).toBe(2);
      expect(calls.every(c => c.enforceNonce && c.nonce?.length === 24)).toBe(true);
      const restarted = makeCtx({ db: other, nowMs: 6 * DAY - 1 });
      restarted.scheduler.register(WORLD_TIMER, worldBroadcastHandler(sender, restarted));
      restarted.scheduler.enqueue({ kind: WORLD_TIMER, userId: '0', refId: 0, originGuildId: null, firesAt: restarted.now() });
      await restarted.scheduler.tick(restarted.now());
      expect(calls).toHaveLength(2);
      expect(db.select().from(schema.timers).all().filter(t => t.handledAt === null)).toHaveLength(1);
      restarted.setNow(6 * DAY);
      await restarted.scheduler.tick(restarted.now());
      expect(calls).toHaveLength(4);
      expect(new Set(calls.map(c => c.nonce)).size).toBe(4);
    } finally {
      other.$client.close(); db.$client.close(); rmSync(dir, { recursive: true, force: true });
    }
  });

  it('respects an opt-out while a previous destination is sending', async () => {
    const ctx = makeCtx({ nowMs: DAY });
    ctx.db.insert(schema.guildSettings).values(['g1', 'g2'].map(id => ({
      guildId: id, notifyChannelId: id, worldBroadcast: true,
    }))).run();
    const s = fakeSender();
    const sender = { ...s, channelSend: async (id: string, payload: unknown, guild: string) => {
      await s.channelSend(id, payload, guild);
      ctx.db.update(schema.guildSettings).set({ worldBroadcast: false })
        .where(eq(schema.guildSettings.guildId, id === 'g1' ? 'g2' : 'g1')).run();
    } };
    const timer = { id: 1, kind: WORLD_TIMER, userId: '0', refId: 0, originGuildId: null, firesAt: DAY, handledAt: null };
    await worldBroadcastHandler(sender, ctx)(timer);
    expect(s.channel).toHaveLength(1);
    expect(ctx.db.select().from(schema.guildSettings).all().filter(g => g.worldNewsAttemptDay !== null)).toHaveLength(1);
  });

  it('continues to other servers and schedules tomorrow if one reservation fails', async () => {
    const ctx = makeCtx({ nowMs: DAY });
    ctx.db.insert(schema.guildSettings).values(['g1', 'g2'].map(id => ({
      guildId: id, notifyChannelId: id, worldBroadcast: true,
    }))).run();
    ctx.db.$client.exec("CREATE TRIGGER block_reservation BEFORE UPDATE OF world_news_attempt_day ON guild_settings WHEN OLD.guild_id = 'g1' BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END");
    const s = fakeSender();
    const timer = { id: 1, kind: WORLD_TIMER, userId: '0', refId: 0, originGuildId: null, firesAt: DAY, handledAt: null };
    await worldBroadcastHandler(s, ctx)(timer);
    expect(s.channel.map(c => c.channelId)).toEqual(['g2']);
    expect(ctx.db.select().from(schema.timers).all()).toMatchObject([{ kind: WORLD_TIMER, firesAt: 2 * DAY }]);
  });

  it.each(['opt out', 'new channel', 'midnight', 'unchanged'] as const)(
    'rechecks the destination after Discord lookup (%s)', async change => {
      const ctx = makeCtx({ nowMs: DAY });
      ctx.db.insert(schema.guildSettings).values({ guildId: 'g', notifyChannelId: 'c', worldBroadcast: true }).run();
      const client = new Client({ intents: [] });
      const send = vi.fn(async (_message: MessagePayload) => ({}));
      vi.spyOn(client.channels, 'fetch').mockImplementation(async () => {
        if (change === 'midnight') ctx.setNow(2 * DAY);
        if (change === 'opt out') ctx.db.update(schema.guildSettings).set({ worldBroadcast: false }).run();
        if (change === 'new channel') ctx.db.update(schema.guildSettings).set({ notifyChannelId: 'elsewhere' }).run();
        return { id: 'c', client, guildId: 'g', type: ChannelType.GuildText, isTextBased: () => true, send } as unknown as TextChannel;
      });
      try {
        await worldBroadcastHandler(clientSender(client), ctx)({ id: 1, kind: WORLD_TIMER, userId: '0', refId: 0,
          originGuildId: null, firesAt: DAY, handledAt: null });
        expect(send).toHaveBeenCalledTimes(change === 'unchanged' ? 1 : 0);
        if (change === 'unchanged') expect(send.mock.calls[0][0].body)
          .toMatchObject({ nonce: expect.stringMatching(/^[0-9a-f]{24}$/), enforce_nonce: true });
      } finally { await client.destroy(); }
    });

  it('never sends a DM', async () => {
    const ctx = makeCtx({ nowMs: 5 * DAY });
    ctx.db.insert(schema.guildSettings).values({ guildId: 'g', notifyChannelId: 'c', worldBroadcast: true }).run();
    const s = fakeSender();
    await worldBroadcastHandler(s, ctx)({ id: 1, kind: WORLD_TIMER, userId: '0', refId: 0, originGuildId: null, firesAt: 5 * DAY, handledAt: null });
    expect(s.dm).toEqual([]);
  });

  it('re-arms itself for the next UTC midnight', async () => {
    const ctx = makeCtx({ nowMs: 5 * DAY + 1000 });
    const s = fakeSender();
    await worldBroadcastHandler(s, ctx)({ id: 1, kind: WORLD_TIMER, userId: '0', refId: 0, originGuildId: null, firesAt: 5 * DAY, handledAt: null });
    const timers = ctx.db.select().from(schema.timers).all();
    expect(timers.filter((t) => t.kind === WORLD_TIMER).map((t) => t.firesAt)).toEqual([6 * DAY]);
  });

  it('re-arms from ctx.now(), not from the missed firesAt, after a multi-day gap', async () => {
    // Distinguishes the shipped `nextMidnight(ctx.now())` from the forbidden
    // `t.firesAt + DAY_MS`: every other re-arm fixture keeps nowMs and firesAt
    // on the same UTC day, so both forms land on 6*DAY there. A restart after
    // a multi-day outage is the case where they diverge — firesAt is stale at
    // 5*DAY, but real time has moved to partway through day 8, so the correct
    // re-arm is the next midnight after NOW (9*DAY), not firesAt+DAY_MS (6*DAY).
    const ctx = makeCtx({ nowMs: 8 * DAY + 500 });
    // Also seed an opted-in guild with a channel, so the sent PAYLOAD (not
    // just the re-arm) is exercised here — this is otherwise the only
    // fixture in the file where nowMs and firesAt fall on different days, and
    // no existing test reads the sent payload at all. Day 5 (the stale
    // firesAt) is Heat Wave; day 8 (ctx.now()) is Cold Snap — genuinely
    // different events, verified via worldEventFor, not assumed.
    ctx.db.insert(schema.guildSettings).values({ guildId: 'g', notifyChannelId: 'c', worldBroadcast: true }).run();
    const s = fakeSender();
    await worldBroadcastHandler(s, ctx)({ id: 1, kind: WORLD_TIMER, userId: '0', refId: 0, originGuildId: null, firesAt: 5 * DAY, handledAt: null });
    const timers = ctx.db.select().from(schema.timers).all();
    expect(timers.filter((t) => t.kind === WORLD_TIMER).map((t) => t.firesAt)).toEqual([9 * DAY]);
    const sent = s.channel[0].payload as { embeds: Array<{ toJSON(): { title?: string } }> };
    expect(sent.embeds[0].toJSON().title).toContain('Cold Snap');      // ctx.now()'s (day 8) event
    expect(sent.embeds[0].toJSON().title).not.toContain('Heat Wave');  // firesAt's (day 5) event — must not leak in
  });

  it.each([false, true])('re-arms even when a channel send throws (broken log: %s)', async broken => {
    const ctx = makeCtx({ nowMs: 5 * DAY });
    ctx.db.insert(schema.guildSettings).values([
      { guildId: 'g1', notifyChannelId: 'bad', worldBroadcast: true },
      { guildId: 'g2', notifyChannelId: 'ok',  worldBroadcast: true },
    ]).run();
    const s = fakeSender();
    const throwing = { ...s, channelSend: async (id: string, p: unknown, guildId: string) => {
      if (id === 'bad') throw new Error('channel gone');
      return s.channelSend(id, p, guildId);
    } };
    const warn = vi.spyOn(logger, 'warn');
    if (broken) warn.mockImplementation(() => { throw new Error('log unavailable'); });
    try {
      await expect(worldBroadcastHandler(throwing, ctx)({ id: 1, kind: WORLD_TIMER, userId: '0', refId: 0, originGuildId: null, firesAt: 5 * DAY, handledAt: null })).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledOnce();
    } finally { warn.mockRestore(); }
    expect(s.channel.map((c) => c.channelId)).toEqual(['ok']);
    expect(ctx.db.select().from(schema.timers).all().filter((t) => t.kind === WORLD_TIMER)).toHaveLength(1);
  });

  it('converges two pending timers to one instead of compounding, when both fire in the same tick', async () => {
    // world_broadcast is the repo's first SELF-rescheduling timer kind: handling
    // one always enqueues its own successor, so — unlike the other three kinds,
    // which degrade to at most one duplicate message per stray fire — an
    // unguarded re-arm here doubles the pending count on every fire (2 -> 4 ->
    // 8 ...) instead of converging. This mirrors two bot processes racing the
    // same due timer (this repo's CLAUDE.md: exactly one instance per token,
    // but the DB itself does not enforce it): seed two pending rows directly,
    // then drain them through the real Scheduler — which marks handledAt
    // sequentially after each handler resolves, exactly as production does —
    // rather than invoking the handler function twice by hand.
    const ctx = makeCtx({ nowMs: 5 * DAY });
    const s = fakeSender();
    ctx.scheduler.enqueue({ kind: WORLD_TIMER, userId: '0', refId: 0, originGuildId: null, firesAt: 5 * DAY });
    ctx.scheduler.enqueue({ kind: WORLD_TIMER, userId: '0', refId: 0, originGuildId: null, firesAt: 5 * DAY });
    ctx.scheduler.register(WORLD_TIMER, worldBroadcastHandler(s, ctx));
    const fired = await ctx.scheduler.tick(ctx.now());
    expect(fired).toBe(2);
    const pending = ctx.db.select().from(schema.timers).all()
      .filter((t) => t.kind === WORLD_TIMER && t.handledAt === null);
    expect(pending).toHaveLength(1);
  });

  it('arms exactly once however many times boot runs, and ignores a decoy timer of a different kind', () => {
    // A regression that dropped the `kind` clause from armWorldBroadcast's
    // guard would still pass against an empty timers table; production
    // routinely has other pending kinds (egg_hatch, expedition_return,
    // breeding_ready) at boot, so seed one to make that failure mode real.
    const ctx = makeCtx({ nowMs: 5 * DAY });
    ctx.config.modules.world = true;
    ctx.scheduler.enqueue({ kind: 'egg_hatch', userId: 'u1', refId: 7, originGuildId: null, firesAt: 6 * DAY });
    armWorldBroadcast(ctx);
    armWorldBroadcast(ctx);
    armWorldBroadcast(ctx);
    const timers = ctx.db.select().from(schema.timers).all();
    expect(timers.filter((t) => t.kind === WORLD_TIMER)).toHaveLength(1);
    expect(timers.filter((t) => t.kind === 'egg_hatch')).toEqual([
      { id: expect.any(Number), kind: 'egg_hatch', userId: 'u1', refId: 7, originGuildId: null, firesAt: 6 * DAY, handledAt: null },
    ]);
  });

  it('survives adminReset of an arbitrary player', async () => {
    const ctx = makeCtx({ nowMs: 5 * DAY });
    ctx.config.modules.world = true;
    armWorldBroadcast(ctx);
    const { getOrCreateUser } = await import('../src/modules/park/service.js');
    const { adminReset } = await import('../src/modules/admin/service.js');
    getOrCreateUser(ctx, 'u1', 'U1');
    adminReset(ctx, 'u1');
    expect(ctx.db.select().from(schema.timers).all().filter((t) => t.kind === WORLD_TIMER)).toHaveLength(1);
  });
});
