import { describe, expect, it, vi } from 'vitest';
import { Client, MessageFlags, MessagePayload, Routes } from 'discord.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { fakeCommand, makeCtx, replyText } from './harness.js';
import { createDb, migrateDb, schema } from '../src/core/db/index.js';
import { DAY_MS } from '../src/core/clock.js';
import { logger } from '../src/core/logger.js';
import { Scheduler } from '../src/core/scheduler.js';
import { activityHistory, HISTORY_TTL, pruneActivityHistory } from '../src/core/activity-history.js';
import { clientSender, eggHatchHandler } from '../src/core/notify.js';
import { pruneAlertRecords } from '../src/modules/park/alert-record.js';
import { adminModule } from '../src/modules/admin/index.js';
import { adminFastForward, adminReset } from '../src/modules/admin/service.js';

function readyEgg(ctx: ReturnType<typeof makeCtx>) {
  ctx.db.insert(schema.users).values({ discordId: 'player', createdAt: 0, lastCollectAt: 0 }).run();
  const { id } = ctx.db.insert(schema.eggs).values({
    userId: 'player', rarity: 'common', source: 'shop', obtainedAt: 0, incubationStartedAt: 0, hatchesAt: 10,
  }).returning().get();
  return { userId: 'player', refId: id, originGuildId: null };
}

describe('activity reminder support history', () => {
  it('reserves before sending across two connections and keeps an unconfirmed send suppressed after restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dino-reminder-history-'));
    const path = join(dir, 'fixture.db');
    const db = createDb(path);
    const other = createDb(path);
    try {
      migrateDb(db);
      const first = makeCtx({ nowMs: 20, db, scheduler: new Scheduler(db) });
      const second = makeCtx({ nowMs: 20, db: other, scheduler: new Scheduler(other) });
      const t = readyEgg(first);
      let acknowledge!: () => void;
      const gate = new Promise<void>(res => { acknowledge = res; });
      const send = vi.fn(async () => { await gate; throw new Error('lost acknowledgement'); });
      const sender = { channelSend: vi.fn(), dmSend: send };
      const pending = eggHatchHandler(sender, first)(t);
      expect(activityHistory(second, 'player', 1)[0].outcome).toBe('uncertain');
      await eggHatchHandler(sender, second)(t);
      acknowledge();
      await pending;
      const replay = new Scheduler(other);
      replay.register('egg_hatch', eggHatchHandler(sender, second));
      replay.enqueue({ ...t, kind: 'egg_hatch', firesAt: 10 });
      await replay.tick(20);
      expect(send).toHaveBeenCalledTimes(1);
      expect(activityHistory(second, 'player', 1)).toEqual([{ kind: 'egg_hatch', outcome: 'uncertain', at: 20, attempts: 1 }]);
    } finally {
      other.$client.close();
      db.$client.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(['success', 'temporary failure', 'collected'] as const)('schedules one safe retry and records %s', async (after) => {
    const ctx = makeCtx({ nowMs: 20 });
    const t = readyEgg(ctx);
    const client = new Client({ intents: [] });
    const open = vi.spyOn(client.users, 'createDM').mockRejectedValue(Object.assign(new Error('fixture'), { status: 503 }));
    const send = vi.fn();
    const handler = eggHatchHandler(clientSender(client), ctx);
    ctx.scheduler.register('egg_hatch', handler);
    try {
      await handler(t);
      await handler(t);
      expect(open).toHaveBeenCalledOnce();
      expect(activityHistory(ctx, 'player', 1)[0].outcome).toBe('retryable');
      const due = 20 + 15 * 60_000;
      ctx.setNow(due - 1);
      expect(await ctx.scheduler.tick(ctx.now())).toBe(0);
      if (after === 'success') open.mockResolvedValue({ client, send } as never);
      if (after === 'collected') ctx.db.delete(schema.eggs).run();
      ctx.setNow(due);
      expect(await ctx.scheduler.tick(due)).toBe(1);
      expect(activityHistory(ctx, 'player', 1)[0]).toMatchObject({
        attempts: after === 'collected' ? 1 : 2,
        outcome: after === 'success' ? 'delivered' : after === 'collected' ? 'obsolete' : 'exhausted',
      });
      expect(await ctx.scheduler.tick(due + DAY_MS)).toBe(0);
      expect(open).toHaveBeenCalledTimes(after === 'collected' ? 1 : 2);
    } finally { await client.destroy(); }
  });

  it.each([1, 25])('an admin fast-forward of %i hours preserves the retry delay and activity expiry', async hours => {
    const ctx = makeCtx({ nowMs: 20 });
    const t = readyEgg(ctx);
    const client = new Client({ intents: [] });
    const open = vi.spyOn(client.users, 'createDM').mockRejectedValue(Object.assign(new Error('fixture'), { status: 503 }));
    const handler = eggHatchHandler(clientSender(client), ctx);
    ctx.scheduler.register('egg_hatch', handler);
    try {
      await handler(t);
      adminFastForward(ctx, 'player', hours);
      await ctx.scheduler.tick(ctx.now());
      expect(open).toHaveBeenCalledOnce();
      const retry = 20 + 15 * 60_000;
      ctx.setNow(retry);
      const send = vi.fn();
      open.mockResolvedValue({ client, send } as never);
      await ctx.scheduler.tick(retry);
      expect(send).toHaveBeenCalledTimes(hours === 1 ? 1 : 0);
      expect(activityHistory(ctx, 'player', 1)[0]).toMatchObject({
        outcome: hours === 1 ? 'delivered' : 'expired', attempts: hours === 1 ? 2 : 1,
      });
    } finally { await client.destroy(); }
  });

  it('reserves the live egg deadline when it changes just before the writer transaction', async () => {
    const ctx = makeCtx({ nowMs: 20 });
    const t = readyEgg(ctx);
    const transaction = ctx.db.transaction.bind(ctx.db);
    vi.spyOn(ctx.db, 'transaction').mockImplementationOnce((callback, options) => {
      ctx.db.update(schema.eggs).set({ hatchesAt: 5 }).run();
      return transaction(callback, options);
    });
    const send = vi.fn();
    await eggHatchHandler({ channelSend: vi.fn(), dmSend: send }, ctx)(t);
    expect(send).toHaveBeenCalledOnce();
    expect(ctx.db.select().from(schema.alertsSent).get()).toMatchObject({ firedForMs: 5, deliveryState: 'delivered' });
  });

  it('keeps private error payloads out of the support and timer error paths', async () => {
    const ctx = makeCtx({ nowMs: 20 });
    const t = readyEgg(ctx);
    const error = Object.assign(new Error('fixture'), { requestBody: { content: 'fixture private history' } });
    const cmd = fakeCommand({ user: 'owner', name: 'admin', sub: 'reminders', options: { user: 'player' } });
    const command = cmd.asChatInput();
    vi.spyOn(command, 'reply').mockRejectedValueOnce(error);
    await expect(adminModule.commands[0].execute(ctx, command)).rejects.toThrow('Activity reminder lookup failed');
    const denied = fakeCommand({ user: 'ordinary', name: 'admin', sub: 'reminders', options: { user: 'player' } }).asChatInput();
    vi.spyOn(denied, 'reply').mockRejectedValueOnce(error);
    await expect(adminModule.commands[0].execute(ctx, denied)).rejects.toThrow('Could not acknowledge owner-only command');
    const log = vi.spyOn(logger, 'error').mockImplementation(() => {});
    try {
      ctx.scheduler.enqueue({ ...t, kind: 'egg_hatch', firesAt: 10 });
      ctx.scheduler.register('egg_hatch', async () => { throw error; });
      await ctx.scheduler.tick(20);
      expect(log).toHaveBeenCalledExactlyOnceWith({ timerId: expect.any(Number), kind: 'egg_hatch' }, 'timer failed');
    } finally { log.mockRestore(); }
  });

  it.each([403, 503])('allows a later deadline after terminal setup failure %s', async status => {
    const ctx = makeCtx({ nowMs: 20 });
    const t = readyEgg(ctx);
    const client = new Client({ intents: [] });
    const open = vi.spyOn(client.users, 'createDM').mockRejectedValue(Object.assign(new Error('setup'), { status }));
    const handler = eggHatchHandler(clientSender(client), ctx);
    ctx.scheduler.register('egg_hatch', handler);
    try {
      await handler(t);
      ctx.setNow(20 + 15 * 60_000);
      await ctx.scheduler.tick(ctx.now());
      expect(activityHistory(ctx, 'player', 1)[0].outcome).toBe(status === 403 ? 'blocked' : 'exhausted');
      const send = vi.fn();
      open.mockResolvedValue({ client, send } as never);
      ctx.db.update(schema.eggs).set({ hatchesAt: ctx.now() }).run();
      await handler(t);
      await handler(t);
      expect(send).toHaveBeenCalledOnce();
      expect(activityHistory(ctx, 'player', 1)[0].attempts).toBe(status === 403 ? 2 : 3);
    } finally { await client.destroy(); }
  });

  it('gives a postponed occurrence its own setup retry and preserves the total attempt count', async () => {
    const ctx = makeCtx({ nowMs: 20 });
    const t = readyEgg(ctx);
    const client = new Client({ intents: [] });
    const open = vi.spyOn(client.users, 'createDM').mockRejectedValue(Object.assign(new Error('setup'), { status: 503 }));
    const handler = eggHatchHandler(clientSender(client), ctx);
    ctx.scheduler.register('egg_hatch', handler);
    try {
      await handler(t);
      ctx.db.update(schema.eggs).set({ hatchesAt: 30 }).run();
      ctx.setNow(30);
      await handler(t);
      expect(activityHistory(ctx, 'player', 1)[0]).toMatchObject({ outcome: 'retryable', attempts: 2 });
      const send = vi.fn();
      open.mockResolvedValue({ client, send } as never);
      ctx.setNow(30 + 15 * 60_000);
      await ctx.scheduler.tick(ctx.now());
      expect(send).toHaveBeenCalledOnce();
      expect(activityHistory(ctx, 'player', 1)[0]).toMatchObject({ outcome: 'delivered', attempts: 3 });
    } finally { await client.destroy(); }
  });

  it.each([false, true])('rearms a postponed egg even when the earlier setup rejects (%s)', async blocked => {
    const ctx = makeCtx({ nowMs: 20 });
    const t = readyEgg(ctx);
    const client = new Client({ intents: [] });
    const send = vi.fn();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const open = vi.spyOn(client.users, 'createDM').mockImplementationOnce(async () => {
      await gate;
      if (blocked) throw Object.assign(new Error('denied'), { status: 403 });
      return { client, send } as never;
    }).mockResolvedValue({ client, send } as never);
    const first = ctx.scheduler;
    const other = new Scheduler(ctx.db);
    const handler = eggHatchHandler(clientSender(client), ctx);
    first.register('egg_hatch', handler);
    other.register('egg_hatch', handler);
    first.enqueue({ ...t, kind: 'egg_hatch', firesAt: 10 });
    try {
      const pending = first.tick(20);
      expect(open).toHaveBeenCalledOnce();
      ctx.db.update(schema.eggs).set({ hatchesAt: 21 }).run();
      ctx.db.update(schema.timers).set({ firesAt: 21 }).run();
      ctx.setNow(22);
      expect(await other.tick(22)).toBe(1);
      release();
      await pending;
      expect(send).not.toHaveBeenCalled();
      await other.tick(23);
      await first.tick(24);
      expect(send).toHaveBeenCalledOnce();
      expect(activityHistory(ctx, 'player', 1)[0]).toMatchObject({ outcome: 'delivered', attempts: 2 });
    } finally {
      release();
      await client.destroy();
    }
  });

  it('records expiry when the activity is fast-forwarded during DM setup', async () => {
    const ctx = makeCtx({ nowMs: 20 });
    const t = readyEgg(ctx);
    const client = new Client({ intents: [] });
    const send = vi.fn();
    vi.spyOn(client.users, 'createDM').mockImplementationOnce(async () => {
      adminFastForward(ctx, 'player', 25);
      return { client, send } as never;
    });
    try {
      await eggHatchHandler(clientSender(client), ctx)(t);
      expect(send).not.toHaveBeenCalled();
      expect(activityHistory(ctx, 'player', 1)[0]).toMatchObject({ outcome: 'expired', attempts: 1 });
    } finally { await client.destroy(); }
  });

  it.each([true, false])('retries a temporary channel setup failure only when the DM definitely failed (%s)', async definite => {
    const ctx = makeCtx({ nowMs: 20 });
    const t = { ...readyEgg(ctx), originGuildId: 'g1' };
    ctx.db.insert(schema.guildSettings).values({ guildId: 'g1', notifyChannelId: '123456789012345678' }).run();
    const client = new Client({ intents: [] });
    vi.spyOn(client.channels, 'fetch').mockRejectedValue(Object.assign(new Error('setup'), { status: 503 }));
    const open = vi.spyOn(client.users, 'createDM');
    if (definite) open.mockRejectedValue(Object.assign(new Error('setup'), { status: 403 }));
    else open.mockResolvedValue({ client, send: async () => { throw new Error('DM acknowledgement lost'); } } as never);
    try {
      await eggHatchHandler(clientSender(client), ctx)(t);
      expect(activityHistory(ctx, 'player', 1)[0].outcome).toBe(definite ? 'retryable' : 'uncertain');
      expect(ctx.db.select().from(schema.timers).all()).toHaveLength(definite ? 1 : 0);
    } finally { await client.destroy(); }
  });

  it.each([{ codes: [403], result: 'blocked' }, { codes: [503, 403], result: 'uncertain' }])(
    'records the acknowledgement history of a private POST: $codes', async ({ codes, result }) => {
      const ctx = makeCtx({ nowMs: 20 });
      const t = readyEgg(ctx);
      const replies = [...codes];
      const client = new Client({ intents: [], rest: { retries: 1, makeRequest: async () => {
        const status = replies.shift()!;
        const data = { code: 50007, message: 'private fixture' };
        return { status, statusText: 'Fixture', ok: false, body: null, bodyUsed: false,
          headers: new Headers({ 'Content-Type': 'application/json' }), json: async () => data,
          text: async () => JSON.stringify(data), arrayBuffer: async () => new ArrayBuffer(0) };
      } } });
      client.rest.setToken('fixture');
      const id = '223456789012345678';
      const send = vi.fn(async (m: MessagePayload) => {
        await client.rest.post(Routes.channelMessages(id), { body: m.body, files: m.files ?? [] });
      });
      vi.spyOn(client.users, 'createDM').mockResolvedValue({ id, client, send } as never);
      try {
        await eggHatchHandler(clientSender(client), ctx)(t);
        expect(replies).toHaveLength(0);
        expect(send).toHaveBeenCalledOnce();
        expect(activityHistory(ctx, 'player', 1)[0].outcome).toBe(result);
        expect(JSON.stringify(ctx.db.select().from(schema.alertsSent).all())).not.toContain('private fixture');
      } finally { await client.destroy(); }
    });

  it('expires at 30 days even before cleanup, preserves care rows, and forgets activity evidence on reset', async () => {
    const ctx = makeCtx({ nowMs: 10 + DAY_MS + 1 });
    const t = readyEgg(ctx);
    const sender = { channelSend: vi.fn(), dmSend: vi.fn() };
    await eggHatchHandler(sender, ctx)(t);
    expect(sender.dmSend).not.toHaveBeenCalled();
    const recorded = ctx.now();
    expect(activityHistory(ctx, 'player', 1)[0].outcome).toBe('expired');
    ctx.db.insert(schema.alertsSent).values({ userId: 'player', kind: 'income_cap', refId: 0, tier: '', firedForMs: 0, sentAt: 0 }).run();
    const cmd = fakeCommand({ user: 'owner', name: 'admin', sub: 'reminders', options: { user: 'player' } });
    await adminModule.commands[0].execute(ctx, cmd.asChatInput());
    expect(replyText(cmd.replies[0])).toContain('0 attempts');
    ctx.setNow(recorded + HISTORY_TTL - 1);
    pruneAlertRecords(ctx);
    pruneActivityHistory(ctx);
    expect(activityHistory(ctx, 'player', 1)).toHaveLength(1);
    ctx.setNow(recorded + HISTORY_TTL);
    expect(activityHistory(ctx, 'player', 1)).toHaveLength(0);
    pruneActivityHistory(ctx);
    expect(ctx.db.select().from(schema.alertsSent).all().map(r => r.kind)).toEqual(['income_cap']);
    ctx.db.update(schema.eggs).set({ hatchesAt: ctx.now() }).where(eq(schema.eggs.id, t.refId)).run();
    await eggHatchHandler(sender, ctx)(t);
    expect(activityHistory(ctx, 'player', 1)).toHaveLength(1);
    adminReset(ctx, 'player');
    expect(activityHistory(ctx, 'player', 1)).toHaveLength(0);
  });

  it('provides a private owner-only lookup scoped to the requested player and page', async () => {
    const ctx = makeCtx({ nowMs: 20 });
    const t = readyEgg(ctx);
    await eggHatchHandler({ channelSend: vi.fn(), dmSend: vi.fn() }, ctx)(t);
    for (const [actor, target, page, visible] of [
      ['owner', 'player', 1, true], ['ordinary', 'player', 1, false], ['owner', 'other', 1, false], ['owner', 'player', 2, false],
    ] as const) {
      const cmd = fakeCommand({ user: actor, name: 'admin', sub: 'reminders', options: { user: target, page } });
      await adminModule.commands[0].execute(ctx, cmd.asChatInput());
      expect(cmd.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
      expect(replyText(cmd.replies[0]).includes('Discord accepted the reminder')).toBe(visible);
      expect(replyText(cmd.replies[0]).includes('1 attempt')).toBe(visible);
    }
  });
});
