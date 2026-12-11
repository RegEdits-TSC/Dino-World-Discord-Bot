import { describe, expect, it, vi } from 'vitest';
import { ChannelType, ActionRowBuilder, ButtonBuilder, ButtonStyle, AttachmentBuilder, Client, EmbedBuilder, MessagePayload, RESTEvents, Routes } from 'discord.js';
import { makeCtx } from './harness.js';
import { schema } from '../src/core/db/index.js';
import {
  breedingReadyHandler, clientSender, deliverNotification, eggHatchHandler, expeditionReturnHandler,
  type NotifyPayload, type Sender,
} from '../src/core/notify.js';
import { logger } from '../src/core/logger.js';
import { DAY_MS } from '../src/core/clock.js';
import { Scheduler } from '../src/core/scheduler.js';
import { hatchEgg } from '../src/modules/hatchery/service.js';
import { claimExpedition } from '../src/modules/expeditions/service.js';
import { claimBreeding } from '../src/modules/genelab/service.js';
import { hubView } from '../src/modules/hub/service.js';

const activityIsReady = () => true;

function park() {
  const ctx = makeCtx({ nowMs: 20 });
  ctx.db.insert(schema.users).values({ discordId: 'u1', createdAt: 0, lastCollectAt: 0 }).run();
  ctx.db.insert(schema.guildSettings).values({ guildId: 'g1', notifyChannelId: '123456789012345678' }).run();
  return ctx;
}

function readyActivities(ctx: ReturnType<typeof park>, readyAt: number) {
  const egg = ctx.db.insert(schema.eggs).values({
    userId: 'u1', rarity: 'common', source: 'shop', obtainedAt: 0, incubationStartedAt: 1, hatchesAt: readyAt,
  }).returning().get();
  const dig = ctx.db.insert(schema.expeditions).values({
    userId: 'u1', siteId: 'coastal_dig', departedAt: 1, returnsAt: readyAt,
  }).returning().get();
  const pairing = ctx.db.insert(schema.breedings).values({
    userId: 'u1', parentA: 1, parentB: 2, rarity: 'common', startedAt: 1, readyAt,
  }).returning().get();
  return { egg, dig, pairing };
}

it('all three completion handlers skip a second ping after a lost acknowledgement and keep the Hub results ready', async () => {
  const ctx = park();
  const { egg, dig, pairing } = readyActivities(ctx, 10);
  const posts: NotifyPayload[] = [];
  const sender: Sender = {
    channelSend: async (_id, message) => { posts.push(message); throw new Error('acknowledgement lost'); },
    dmSend: vi.fn(),
  };
  const timer = { userId: 'u1', originGuildId: 'g1' };
  await eggHatchHandler(sender, ctx)({ ...timer, refId: egg.id });
  await expeditionReturnHandler(sender, ctx)({ ...timer, refId: dig.id });
  await breedingReadyHandler(sender, ctx)({ ...timer, refId: pairing.id });
  expect(posts).toHaveLength(3);
  expect(sender.dmSend).not.toHaveBeenCalled();
  expect(hubView(ctx, 'u1').map(s => s.id)).toEqual(expect.arrayContaining(['eggs-ready', 'expedition-ready', 'breeding-ready']));
});

describe('24-hour reminder window', () => {
  it.each([
    { age: 0, sends: 3 }, { age: DAY_MS - 1, sends: 3 }, { age: DAY_MS, sends: 3 },
    { age: DAY_MS + 1, sends: 0 }, { age: 2 * DAY_MS, sends: 0 },
  ])('dispatches $sends reminders at age $age and preserves all rewards', async ({ age, sends }) => {
    const ctx = park();
    const readyAt = 10;
    const { egg, dig, pairing } = readyActivities(ctx, readyAt);
    const sender = { channelSend: vi.fn(), dmSend: vi.fn() };
    const scheduler = new Scheduler(ctx.db);
    function register(s: Scheduler) {
      s.register('egg_hatch', eggHatchHandler(sender, ctx));
      s.register('expedition_return', expeditionReturnHandler(sender, ctx));
      s.register('breeding_ready', breedingReadyHandler(sender, ctx));
    }
    register(scheduler);
    ctx.setNow(readyAt + age);
    for (const [kind, refId] of [['egg_hatch', egg.id], ['expedition_return', dig.id], ['breeding_ready', pairing.id]] as const) {
      // A requeued timer must keep the original activity's ready time as its deadline.
      scheduler.enqueue({ kind, refId, userId: 'u1', originGuildId: 'g1', firesAt: ctx.now() });
    }
    expect(await scheduler.tick(ctx.now())).toBe(3);
    const restarted = new Scheduler(ctx.db);
    register(restarted);
    expect(await restarted.tick(ctx.now())).toBe(0);
    expect(sender.channelSend).toHaveBeenCalledTimes(sends);
    expect(sender.dmSend).not.toHaveBeenCalled();
    expect(hubView(ctx, 'u1').map(s => s.id)).toEqual(expect.arrayContaining(['eggs-ready', 'expedition-ready', 'breeding-ready']));
    expect(hatchEgg(ctx, 'u1', egg.id).dinoId).toBeGreaterThan(0);
    expect(claimExpedition(ctx, 'u1').egg.userId).toBe('u1');
    expect(claimBreeding(ctx, 'u1', pairing.id).egg.userId).toBe('u1');
  });

  it('skips a mismatched recipient and a finished egg hatched while the DM was opening', async () => {
    const ctx = park();
    const { egg, dig, pairing } = readyActivities(ctx, 10);
    const sender = { channelSend: vi.fn(), dmSend: vi.fn() };
    const wrong = { userId: 'other-player', originGuildId: null };
    await eggHatchHandler(sender, ctx)({ ...wrong, refId: egg.id });
    await expeditionReturnHandler(sender, ctx)({ ...wrong, refId: dig.id });
    await breedingReadyHandler(sender, ctx)({ ...wrong, refId: pairing.id });
    expect(sender.dmSend).not.toHaveBeenCalled();
    const client = new Client({ intents: [] });
    const post = vi.fn();
    const open = vi.spyOn(client.users, 'createDM').mockImplementation(async () => {
      hatchEgg(ctx, 'u1', egg.id);
      return { client, send: post } as never;
    });
    try {
      await eggHatchHandler(clientSender(client), ctx)({ userId: 'u1', refId: egg.id, originGuildId: null });
      expect(open).toHaveBeenCalledOnce();
      expect(post).not.toHaveBeenCalled();
    } finally {
      await client.destroy();
    }
  });

  it('sends once if an egg and its timer are postponed during DM setup', async () => {
    const ctx = park();
    const { egg } = readyActivities(ctx, 10);
    const client = new Client({ intents: [] });
    const send = vi.fn();
    const dm = { client, send } as never;
    vi.spyOn(client.users, 'createDM').mockImplementationOnce(async () => {
      ctx.db.update(schema.eggs).set({ hatchesAt: 21 }).run();
      ctx.db.update(schema.timers).set({ firesAt: 21 }).run();
      ctx.setNow(22);
      return dm;
    }).mockResolvedValue(dm);
    ctx.scheduler.register('egg_hatch', eggHatchHandler(clientSender(client), ctx));
    ctx.scheduler.enqueue({ kind: 'egg_hatch', userId: 'u1', refId: egg.id, originGuildId: null, firesAt: 10 });
    try {
      await ctx.scheduler.tick(20);
      expect(send).not.toHaveBeenCalled();
      await ctx.scheduler.tick(22);
      await ctx.scheduler.tick(23);
      expect(send).toHaveBeenCalledOnce();
    } finally {
      await client.destroy();
    }
  });

  it.each(['channel', 'dm', 'fallback'] as const)('rechecks expiry after %s destination setup', async (route) => {
    const ctx = park();
    const { egg } = readyActivities(ctx, 10);
    ctx.setNow(10 + DAY_MS);
    const post = vi.fn();
    const client = new Client({ intents: [] });
    const fetch = vi.spyOn(client.channels, 'fetch').mockImplementation(async () => {
      ctx.setNow(11 + DAY_MS);
      if (route === 'fallback') throw new Error('channel unavailable');
      return { client, type: ChannelType.GuildText, guildId: 'g1', permissionsFor: () => ({ has: () => true }), send: post } as never;
    });
    const openDm = vi.spyOn(client.users, 'createDM').mockImplementation(async () => {
      ctx.setNow(11 + DAY_MS);
      return { client, send: post } as never;
    });
    try {
      await eggHatchHandler(clientSender(client), ctx)({ userId: 'u1', refId: egg.id, originGuildId: route === 'dm' ? null : 'g1' });
      expect(fetch).toHaveBeenCalledTimes(route === 'dm' ? 0 : 1);
      expect(openDm).toHaveBeenCalledTimes(route === 'dm' ? 1 : 0);
      expect(post).not.toHaveBeenCalled();
      expect(hubView(ctx, 'u1').some(s => s.id === 'eggs-ready')).toBe(true);
    } finally {
      await client.destroy();
    }
  });
});

describe('Discord activity reminder transport', () => {
  it.each([
    { statuses: [403], dms: 1 },
    { statuses: [415], dms: 1 },
    { statuses: [400], dms: 1 },
    { statuses: [422], dms: 1 },
    { statuses: [425], dms: 1 },
    { statuses: [503, 425], dms: 0 },
    { statuses: [413], dms: 1 },
    { statuses: [503, 413], dms: 0 },
    { statuses: [503, 415], dms: 0 },
    { statuses: [503, 403], dms: 0 },
    { statuses: [503, 503], dms: 0 },
    { statuses: [200], dms: 0 },
  ])('uses the acknowledgement history for $statuses', async ({ statuses, dms }) => {
    const ctx = park();
    const replies = [...statuses];
    // Exercise the installed Discord REST queue, including its internal retry.
    // Every request terminates in this in-process response factory.
    const privateChannel = '223456789012345678';
    const transport = vi.fn(async (url: string) => {
      const status = url.includes(privateChannel) ? 200 : replies.shift();
      if (!status) throw new Error('Unplanned request');
      const data = { code: 50013, message: 'Fixture' };
      return {
        status, statusText: 'Fixture', ok: status === 200, body: null, bodyUsed: false,
        headers: new Headers({ 'Content-Type': 'application/json' }),
        json: async () => data, text: async () => JSON.stringify(data), arrayBuffer: async () => new ArrayBuffer(0),
      };
    });
    const client = new Client({ intents: [], rest: { retries: 1, makeRequest: transport } });
    client.rest.setToken('fixture');
    Object.defineProperty(client, 'user', { value: { id: 'bot' }, configurable: true, writable: true });
    const channelId = '123456789012345678';
    const send = vi.fn(async (message: MessagePayload) => {
      await client.rest.post(Routes.channelMessages(channelId), { body: message.body, files: message.files ?? [] });
    });
    vi.spyOn(client.channels, 'fetch').mockResolvedValue({ client, type: ChannelType.GuildText, guildId: 'g1', permissionsFor: () => ({ has: () => true }), send } as never);
    const privatePost = vi.fn(async (message: MessagePayload) => {
      await client.rest.post(Routes.channelMessages(privateChannel), { body: message.body, files: message.files ?? [] });
    });
    vi.spyOn(client.users, 'createDM').mockResolvedValue({ client, send: privatePost } as never);
    const listeners = client.rest.listenerCount(RESTEvents.Response);
    const button = new ButtonBuilder().setCustomId('hatch:crack:1').setLabel('Hatch').setStyle(ButtonStyle.Primary);
    try {
      const payload = {
        content: 'Ready', files: [new AttachmentBuilder(Buffer.from('art'), { name: 'fixture.webp' })],
        components: [new ActionRowBuilder<ButtonBuilder>().addComponents(button)],
      };
      await deliverNotification(clientSender(client), ctx, 'u1', 'g1', payload, activityIsReady);
      expect(transport).toHaveBeenCalledTimes(statuses.length + dms);
      expect(send.mock.calls[0][0].body).toMatchObject({ enforce_nonce: true, nonce: expect.any(String), allowed_mentions: { users: ['u1'] } });
      expect(privatePost).toHaveBeenCalledTimes(dms);
      if (dms) {
        const message = privatePost.mock.calls[0][0];
        expect(message.body).toMatchObject({
          content: 'Ready', enforce_nonce: true, nonce: expect.any(String),
          components: [{ components: [{ custom_id: 'hatch:crack:1' }] }],
        });
        expect(message.files).toHaveLength([400, 413, 415, 422].includes(statuses[0]) ? 0 : 1);
      }
      expect(client.rest.listenerCount(RESTEvents.Response)).toBe(listeners);
    } finally {
      await client.destroy();
    }
  });

  it.each(['g1', null])('sends a usable private reminder when artwork cannot be prepared (guild %s)', async (guild) => {
    const ctx = park();
    const client = new Client({ intents: [] });
    Object.defineProperty(client, 'user', { value: { id: 'bot' }, configurable: true, writable: true });
    const send = vi.fn();
    vi.spyOn(client.channels, 'fetch').mockResolvedValue({ client, type: ChannelType.GuildText, guildId: 'g1', permissionsFor: () => ({ has: () => true }), send } as never);
    const dm = vi.fn(async (message: NotifyPayload | MessagePayload) =>
      message instanceof MessagePayload ? message.options : message);
    vi.spyOn(client.users, 'createDM').mockResolvedValue({ client, send: dm } as never);
    try {
      await deliverNotification(clientSender(client), ctx, 'u1', guild, {
        files: [new AttachmentBuilder('missing-fixture-art.webp')],
        embeds: [new EmbedBuilder().setTitle('Egg ready').setDescription('Use /hatch.').setImage('attachment://missing-fixture-art.webp')],
      }, activityIsReady);
      expect(send).not.toHaveBeenCalled();
      expect(dm).toHaveBeenCalledTimes(1);
      const sent = await dm.mock.results[0].value;
      expect(sent).toMatchObject({
        content: 'Egg ready\nUse /hatch.', nonce: expect.any(String), enforceNonce: true, allowedMentions: { parse: [] },
      });
      expect(sent).not.toHaveProperty('files');
    } finally {
      await client.destroy();
    }
  });

  it('a direct activity DM keeps one enforced nonce through a Discord retry', async () => {
    const ctx = park();
    const bodies: Array<{ nonce: string; enforce_nonce: boolean }> = [];
    const client = new Client({ intents: [], rest: { retries: 1, makeRequest: async (_url, init) => {
      bodies.push(JSON.parse(String(init.body)));
      const status = bodies.length === 1 ? 503 : 200;
      return {
        status, statusText: 'Fixture', ok: status === 200, body: null, bodyUsed: false,
        headers: new Headers({ 'Content-Type': 'application/json' }),
        json: async () => ({}), text: async () => '{}', arrayBuffer: async () => new ArrayBuffer(0),
      };
    } } });
    client.rest.setToken('fixture');
    const channel = { client, send: async (message: MessagePayload) => {
      await client.rest.post(Routes.channelMessages('123456789012345678'), { body: message.body });
    } };
    vi.spyOn(client.users, 'createDM').mockResolvedValue(channel as never);
    try {
      await deliverNotification(clientSender(client), ctx, 'u1', null, 'Ready', activityIsReady);
      expect(bodies).toHaveLength(2);
      expect(bodies[0]).toMatchObject({ nonce: expect.any(String), enforce_nonce: true });
      expect(bodies[1]).toEqual(bodies[0]);
    } finally {
      await client.destroy();
    }
  });

  it('logs the status of a failed private send without logging private message contents', async () => {
    const ctx = park();
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const error = Object.assign(new Error('fixture'), { status: 403, requestBody: { content: 'private fixture' } });
      await deliverNotification({
        channelSend: vi.fn(), dmSend: async () => { throw error; },
      }, ctx, 'u1', null, 'private fixture', activityIsReady);
      expect(warn).toHaveBeenCalledExactlyOnceWith({ status: 403 }, 'notify DM failed');
    } finally {
      warn.mockRestore();
    }
  });

  it('falls back when fetching the destination fails before any message can be sent', async () => {
    const ctx = park();
    const sender = clientSender({ channels: { fetch: async () => { throw new Error('Unknown channel'); } } } as never);
    const dmSend = vi.fn(async () => {});
    await deliverNotification({ ...sender, dmSend }, ctx, 'u1', 'g1', 'Ready', activityIsReady);
    expect(dmSend).toHaveBeenCalledExactlyOnceWith('u1', 'Ready', activityIsReady);
  });
});
