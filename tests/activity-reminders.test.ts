import { describe, expect, it, vi } from 'vitest';
import { Client, RESTEvents, Routes } from 'discord.js';
import { makeCtx } from './harness.js';
import { schema } from '../src/core/db/index.js';
import {
  breedingReadyHandler, clientSender, deliverNotification, eggHatchHandler, expeditionReturnHandler,
  type NotifyPayload, type Sender,
} from '../src/core/notify.js';
import { hubView } from '../src/modules/hub/service.js';

function park() {
  const ctx = makeCtx({ nowMs: 20 });
  ctx.db.insert(schema.users).values({ discordId: 'u1', createdAt: 0, lastCollectAt: 0 }).run();
  ctx.db.insert(schema.guildSettings).values({ guildId: 'g1', notifyChannelId: '123456789012345678' }).run();
  return ctx;
}

it('all three completion handlers skip a second ping after a lost acknowledgement and keep the Hub results ready', async () => {
  const ctx = park();
  const egg = ctx.db.insert(schema.eggs).values({
    userId: 'u1', rarity: 'common', source: 'shop', obtainedAt: 0, incubationStartedAt: 1, hatchesAt: 10,
  }).returning().get();
  const dig = ctx.db.insert(schema.expeditions).values({
    userId: 'u1', siteId: 'coastal_dig', departedAt: 1, returnsAt: 10,
  }).returning().get();
  const pairing = ctx.db.insert(schema.breedings).values({
    userId: 'u1', parentA: 1, parentB: 2, rarity: 'common', startedAt: 1, readyAt: 10,
  }).returning().get();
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

describe('Discord activity reminder transport', () => {
  it.each([
    { statuses: [403], dms: 1 },
    { statuses: [503, 403], dms: 0 },
    { statuses: [503, 503], dms: 0 },
    { statuses: [200], dms: 0 },
  ])('uses the acknowledgement history for $statuses', async ({ statuses, dms }) => {
    const ctx = park();
    const replies = [...statuses];
    // Exercise the installed Discord REST queue, including its internal retry.
    // Every request terminates in this in-process response factory.
    const transport = vi.fn(async () => {
      const status = replies.shift();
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
    const channelId = '123456789012345678';
    const send = vi.fn(async (payload: Exclude<NotifyPayload, string>) => {
      await client.rest.post(Routes.channelMessages(channelId), { body: payload });
    });
    vi.spyOn(client.channels, 'fetch').mockResolvedValue({ isTextBased: () => true, send } as never);
    const dmSend = vi.fn(async () => {});
    const listeners = client.rest.listenerCount(RESTEvents.Response);
    try {
      await deliverNotification({ ...clientSender(client), dmSend }, ctx, 'u1', 'g1', 'Ready', 'activity-ready');
      expect(transport).toHaveBeenCalledTimes(statuses.length);
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ enforceNonce: true, nonce: expect.any(String), allowedMentions: { users: ['u1'] } }));
      expect(dmSend).toHaveBeenCalledTimes(dms);
      if (dms) expect(dmSend).toHaveBeenCalledWith('u1', 'Ready');
      expect(client.rest.listenerCount(RESTEvents.Response)).toBe(listeners);
    } finally {
      await client.destroy();
    }
  });

  it('falls back when fetching the destination fails before any message can be sent', async () => {
    const ctx = park();
    const sender = clientSender({ channels: { fetch: async () => { throw new Error('Unknown channel'); } } } as never);
    const dmSend = vi.fn(async () => {});
    await deliverNotification({ ...sender, dmSend }, ctx, 'u1', 'g1', 'Ready', 'activity-ready');
    expect(dmSend).toHaveBeenCalledExactlyOnceWith('u1', 'Ready');
  });
});
