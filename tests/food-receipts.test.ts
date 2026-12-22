import * as parkControls from '../src/modules/park/control-key.js';
import { openParkFromHub } from '../src/modules/park/service.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageFlags } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';
import { createDb, migrateDb, schema } from '../src/core/db/index.js';
import { ModuleRegistry } from '../src/core/modules.js';
import { ALL_MODULES } from '../src/core/module-list.js';
import { routeInteraction } from '../src/core/router.js';
import { readStat } from '../src/core/stats.js';
import { beginDeletion, resolveDeletion } from '../src/modules/account/service.js';
import { adminReset } from '../src/modules/admin/service.js';
import { buyFood, lastFoodReceipt } from '../src/modules/shop/service.js';
import { fakeCommand, makeCtx, testRegistry, newFoodOrder } from './harness.js';

const order = (interactionId: string, user = 'buyer') => fakeCommand({
  name: 'shop', sub: 'food', user, interactionId, options: { item: 'ferns', units: 2 },
});

describe('one-step food orders', () => {
  it('preserves the paid receipt across lost replies, a second connection and restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dw-food-'));
    const path = join(dir, 'fixture.db');
    let first = makeCtx({ db: createDb(path) });
    const second = makeCtx({ db: createDb(path) });
    try {
      openParkFromHub(first, 'buyer', 'Buyer', 0);
      const lost = order('100');
      const reply = vi.spyOn(lost.asChatInput(), 'reply').mockRejectedValue(new Error('lost acknowledgement'));
      await Promise.all([
        routeInteraction(first, testRegistry, lost.asInteraction()),
        routeInteraction(second, testRegistry, order('100').asInteraction()),
      ]);
      expect(reply).toHaveBeenCalledTimes(2);
      expect(reply.mock.calls[1][0]).toMatchObject({ content: expect.stringContaining('/shop receipt'), flags: MessageFlags.Ephemeral });
      const original = lastFoodReceipt(second, 'buyer')!;
      expect(reply.mock.calls[1][0]).toMatchObject({ content: `Food order #${original.id} was recorded for 20 cash. Check your park and balance, or open \`/shop receipt\` for your latest purchase.` });
      expect(original).toMatchObject({ name: 'Ferns', units: 2, total: 20, at: 0 });
      first.db.$client.close();
      first = makeCtx({ db: createDb(path), nowMs: 86_400_000 });
      const replay = order('100');
      await routeInteraction(first, testRegistry, replay.asInteraction());
      expect(replay.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('already processed') });
      expect(readStat(first, 'buyer', 'shop_purchases')).toBe(1);
      expect(first.db.select().from(schema.users).get()?.cash).toBe(480);
      expect(first.economy.getFoodInventory('buyer').ferns).toBe(12);
      const lookup = fakeCommand({ name: 'shop', sub: 'receipt', user: 'buyer' });
      await routeInteraction(first, testRegistry, lookup.asInteraction());
      expect(lookup.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('2× Ferns · Original charge: 20 cash') });
      await routeInteraction(first, testRegistry, order('101').asInteraction());
      expect(readStat(first, 'buyer', 'shop_purchases')).toBe(2);
      expect(lastFoodReceipt(first, 'buyer')!.id).toBeGreaterThan(original.id);
    } finally {
      if (first.db.$client.open) first.db.$client.close();
      second.db.$client.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([1, 2])('keeps the paid receipt when park identity lookup %i fails', async (failureAt) => {
    const ctx = makeCtx();
    openParkFromHub(ctx, 'buyer', 'Buyer', 0);
    const action = order('key-failure');
    const command = action.asChatInput();
    const deliver = command.reply.bind(command);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const reply = vi.spyOn(command, 'reply').mockImplementationOnce(async payload => {
      await pending;
      return deliver(payload);
    });
    const hooks = { postDispatch: vi.fn() };
    const original = parkControls.parkControlKey;
    let reads = 0;
    const lookup = vi.spyOn(parkControls, 'parkControlKey').mockImplementation((...args) => {
      if (++reads === failureAt) throw new Error('synthetic lookup failure');
      return original(...args);
    });
    try {
      let finished = false;
      const routed = routeInteraction(ctx, testRegistry, action.asInteraction(), hooks).then(() => { finished = true; });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(reply).toHaveBeenCalledTimes(1);
      expect(finished).toBe(false);
      release();
      await routed;
      expect(lookup).toHaveBeenCalledTimes(failureAt);
      expect(hooks.postDispatch).not.toHaveBeenCalled();
      expect(action.replies).toHaveLength(1);
      expect(action.replies[0]).toMatchObject({ embeds: [{ data: { description: expect.stringContaining('Paid 20 cash') } }] });
      expect(lastFoodReceipt(ctx, 'buyer')).toMatchObject({ total: 20 });
    } finally {
      release();
      lookup.mockRestore();
      ctx.db.$client.close();
    }
  });

  it('requires an existing park and rejects old Discord orders after deletion and reopening', async () => {
    const ctx = makeCtx({ nowMs: 100 });
    ctx.config.modules.daily = true;
    ctx.config.modules.hub = true;
    const hooks = { preDispatch: vi.fn(), postDispatch: vi.fn() };
    const send = async (name: string, id: string, at: number, displayName = 'Buyer') => {
      const cmd = fakeCommand({ name, sub: name === 'shop' ? 'food' : undefined, user: 'buyer',
        interactionId: id, createdTimestamp: at, options: name === 'shop' ? { item: 'ferns', units: 2 } : {} });
      Object.defineProperty(cmd.asChatInput().user, 'displayName', { value: displayName });
      await routeInteraction(ctx, testRegistry, cmd.asInteraction(), hooks);
      return cmd.replies[0];
    };
    try {
      const openFirst = { flags: MessageFlags.Ephemeral, content: expect.stringContaining('/hub') };
      expect(await send('shop', 'unused', 99)).toMatchObject(openFirst);
      expect(ctx.db.select().from(schema.users).all()).toHaveLength(0);
      const browse = fakeCommand({ name: 'shop', sub: 'view', user: 'buyer' });
      await routeInteraction(ctx, testRegistry, browse.asInteraction());
      expect(await send('shop', 'before-hub', 99)).toMatchObject(openFirst);
      ctx.setNow(10_000);
      await send('hub', 'open', 100);
      await send('shop', 'paid', 101);
      expect(readStat(ctx, 'buyer', 'shop_purchases')).toBe(1);
      expect(resolveDeletion(ctx, 'buyer', beginDeletion(ctx, 'buyer')!, true, 150)).toBe('deleted');
      expect(await send('hub', 'delayed-opening', 110)).toMatchObject({ content: expect.stringContaining('expired') });
      expect(await send('shop', 'unseen', 120)).toMatchObject(openFirst);
      expect(await send('shop', 'paid', 101)).toMatchObject(openFirst);
      expect(ctx.db.select().from(schema.users).all()).toHaveLength(0);
      expect(ctx.db.select().from(schema.txLog).all()).toHaveLength(0);

      // The deletion applied at host time 10,000. Until Discord passes that
      // boundary we cannot tell a genuine reopening from an in-flight command.
      expect(await send('hub', 'early-reopen', 200)).toMatchObject({ content: expect.stringContaining('expired') });
      expect(await send('hub', 'tied-reopen', 10_000)).toMatchObject({ content: expect.stringContaining('expired') });
      expect(ctx.db.select().from(schema.users).all()).toHaveLength(0);

      // The host clock is behind Discord when the player opens their replacement park.
      ctx.setNow(50);
      // The food request arrives first although Discord issued the Hub request earlier.
      expect(await send('shop', 'raced', 10_205)).toMatchObject(openFirst);
      await send('hub', 'reopen', 10_200, 'New name');
      expect(await send('hub', 'current-hub', 10_203, 'New name')).toMatchObject({ embeds: expect.any(Array) });
      hooks.preDispatch.mockClear();
      hooks.postDispatch.mockClear();
      expect(await send('hub', 'delayed-hub', 102, 'Old name')).toMatchObject({ content: expect.stringContaining('expired') });
      for (const [id, time] of [['paid',101], ['unused',99], ['tie',10_200], ['raced',10_205]] as const) {
        expect(await send('shop', id, time, 'Old name')).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('too old') });
      }
      expect(ctx.db.select().from(schema.users).get()).toMatchObject({ cash: 500, displayName: 'New name' });
      expect(hooks.preDispatch).not.toHaveBeenCalled();
      expect(hooks.postDispatch).not.toHaveBeenCalled();
      expect(ctx.economy.getFoodInventory('buyer').ferns).toBe(10);
      expect(ctx.db.select().from(schema.txLog).all()).toHaveLength(0);
      expect(readStat(ctx, 'buyer', 'shop_season_credits')).toBe(0);
      ctx.setNow(20_000); // An ahead host clock must not reject a genuinely newer Discord order.
      await send('shop', 'new', 10_206);
      await send('shop', 'new', 10_206);
      expect(ctx.db.select().from(schema.users).get()?.cash).toBe(480);
      expect(ctx.economy.getFoodInventory('buyer').ferns).toBe(12);
      expect(readStat(ctx, 'buyer', 'shop_season_credits')).toBe(1);
      adminReset(ctx, 'buyer', 10_300);
      hooks.preDispatch.mockClear();
      hooks.postDispatch.mockClear();
      expect(await send('hub', 'before-reset', 10_250, 'Deleted name')).toMatchObject({ content: expect.stringContaining('expired') });
      expect(await send('shop', 'before-reset-order', 10_260)).toMatchObject(openFirst);
      expect(ctx.db.select().from(schema.users).get()?.displayName).toBe('Buyer');
      expect(hooks.preDispatch).not.toHaveBeenCalled();
      expect(hooks.postDispatch).not.toHaveBeenCalled();
      await send('hub', 'after-reset', 10_301);
      await send('shop', 'after-reset-order', 10_302);
      expect(ctx.db.select().from(schema.users).get()?.cash).toBe(480);
    } finally { ctx.db.$client.close(); }
  });

  it('keeps new food buyers waiting for the Hub while established buyers can shop', async () => {
    const ctx = makeCtx();
    ctx.config.modules = { shop: true, hub: true };
    let registry = new ModuleRegistry(ALL_MODULES, ctx.config.modules);
    const buy = async (buyer: string) => {
      const cmd = fakeCommand({ name: 'shop', sub: 'food', user: buyer, options: { item: 'ferns', units: 2 } });
      await routeInteraction(ctx, registry, cmd.asInteraction());
      return cmd.replies[0];
    };
    try {
      const openHub = async (user: string) => {
        const cmd = fakeCommand({ name: 'hub', user });
        await routeInteraction(ctx, registry, cmd.asInteraction());
      };
      await openHub('established');
      ctx.config.modules.hub = false;
      registry = new ModuleRegistry(ALL_MODULES, ctx.config.modules);
      expect(registry.findCommand('hub')).toBeUndefined();
      const unavailable = { flags: MessageFlags.Ephemeral, content: expect.stringContaining('Once the bot operator enables it') };
      expect(await buy('new')).toMatchObject(unavailable);
      expect(ctx.db.select().from(schema.users).all().map(row => row.discordId)).toEqual(['established']);

      const browse = fakeCommand({ name: 'shop', sub: 'view', user: 'new' });
      await routeInteraction(ctx, registry, browse.asInteraction());
      expect(await buy('new')).toMatchObject(unavailable);
      expect(lastFoodReceipt(ctx, 'new')).toBeNull();
      expect(await buy('established')).toMatchObject({ embeds: expect.any(Array) });
      expect(lastFoodReceipt(ctx, 'established')).toMatchObject({ units: 2, total: 20 });
      adminReset(ctx, 'established');
      expect(await buy('established')).toMatchObject(unavailable);

      ctx.config.modules.hub = true;
      registry = new ModuleRegistry(ALL_MODULES, ctx.config.modules);
      expect(await buy('new')).toMatchObject({ content: expect.stringContaining('/hub') });
      await openHub('new');
      await buy('new');
      expect(lastFoodReceipt(ctx, 'new')).toMatchObject({ units: 2, total: 20 });
    } finally { ctx.db.$client.close(); }
  });

  it('protects an empty migrated database from pre-cutover Hub and food requests', async () => {
    const db = createDb(':memory:');
    db.$client.function('unixepoch', (_precision: string) => 1);
    migrateDb(db);
    const ctx = makeCtx({ db, nowMs: 1_000 });
    ctx.config.modules.hub = true;
    const run = async (name: string, createdTimestamp: number) => {
      const cmd = fakeCommand({ name, sub: name === 'shop' ? 'food' : undefined, user: 'erased',
        createdTimestamp, options: name === 'shop' ? { item: 'ferns', units: 1 } : {} });
      await routeInteraction(ctx, testRegistry, cmd.asInteraction());
      return cmd.replies[0];
    };
    try {
      expect(await run('hub', 900)).toMatchObject({ content: expect.stringContaining('expired') });
      expect(await run('shop', 950)).toMatchObject({ content: expect.stringContaining('/hub') });
      expect(db.select().from(schema.users).all()).toEqual([]);
      expect(db.select().from(schema.txLog).all()).toEqual([]);
      await run('hub', 1_001);
      await run('shop', 1_002);
      expect(db.select().from(schema.users).get()?.cash).toBe(490);
    } finally { db.$client.close(); }
  });

  it('uses a private follow-up if Discord already acknowledged the first reply', async () => {
    const ctx = makeCtx();
    openParkFromHub(ctx, 'buyer', 'Buyer', 0);
    const cmd = order('123');
    const interaction = cmd.asChatInput();
    vi.spyOn(interaction, 'reply').mockRejectedValueOnce(new Error('acknowledgement lost'))
      .mockRejectedValueOnce(Object.assign(new Error('acknowledged'), { code: 40060 }));
    const followUp = vi.fn().mockResolvedValue({});
    Object.defineProperty(interaction, 'webhook', { value: { send: followUp } });
    await routeInteraction(ctx, testRegistry, cmd.asInteraction());
    expect(interaction.replied || interaction.deferred).toBe(false);
    expect(followUp).toHaveBeenCalledExactlyOnceWith({
      content: expect.stringContaining('/shop receipt'), flags: MessageFlags.Ephemeral,
    });
    expect(readStat(ctx, 'buyer', 'shop_purchases')).toBe(1);
  });

  it('directs a failed private lookup back to the receipt without suggesting a new purchase', async () => {
    const ctx = makeCtx();
    openParkFromHub(ctx, 'buyer', 'Buyer', 0);
    await routeInteraction(ctx, testRegistry, order('100').asInteraction());
    const lookup = fakeCommand({ name: 'shop', sub: 'receipt', user: 'buyer' });
    vi.spyOn(lookup.asChatInput(), 'reply').mockRejectedValueOnce(new Error('private payload'));
    await routeInteraction(ctx, testRegistry, lookup.asInteraction());
    expect(lookup.replies[0]).toEqual({ flags: MessageFlags.Ephemeral, content: 'Could not display your receipt. Try `/shop receipt` again.' });
    expect(readStat(ctx, 'buyer', 'shop_purchases')).toBe(1);
  });

  it('acknowledges a paid order after its food leaves the catalogue', async () => {
    const ctx = makeCtx();
    openParkFromHub(ctx, 'buyer', 'Buyer', 0);
    ctx.db.insert(schema.txLog).values({ userId: 'buyer', reason: 'shop-food:retired_food:2', cashDelta: -20,
      purchaseMessageId: 'food:100', createdAt: 0 }).run();
    const replay = fakeCommand({ name: 'shop', sub: 'food', user: 'buyer', interactionId: '100',
      options: { item: 'retired_food', units: 2 } });
    await routeInteraction(ctx, testRegistry, replay.asInteraction());
    expect(replay.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('already processed') });
    expect(ctx.db.select().from(schema.txLog).all()).toHaveLength(1);
    expect(ctx.db.select().from(schema.users).get()?.cash).toBe(500);
    expect(ctx.economy.getFoodInventory('buyer').ferns).toBe(10);
    expect(readStat(ctx, 'buyer', 'shop_purchases')).toBe(0);
  });

  it('keeps lookup private, reads legacy purchases, and respects resets and refunds', async () => {
    const ctx = makeCtx();
    const unseen = fakeCommand({ name: 'shop', sub: 'receipt', user: 'new' });
    await routeInteraction(ctx, testRegistry, unseen.asInteraction());
    expect(unseen.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('no recorded food') });
    expect(ctx.db.select().from(schema.users).all()).toHaveLength(0);
    openParkFromHub(ctx, 'buyer', 'Buyer', 0);
    const legacy = buyFood(ctx, 'buyer', 'fish', 1, newFoodOrder(ctx));
    expect(lastFoodReceipt(ctx, 'buyer')).toMatchObject({ id: legacy.receiptId, name: 'Fish', total: 12 });
    const { receiptId } = buyFood(ctx, 'buyer', 'ferns', 2, { id: '100', createdAt: 1 });
    ctx.economy.reverse(receiptId, 10);
    expect(buyFood(ctx, 'buyer', 'ferns', 2, { id: '100', createdAt: 1 })).toMatchObject({ receiptId, replay: true });
    expect(() => buyFood(ctx, 'buyer', 'fish', 2, { id: '100', createdAt: 1 })).toThrow('already in use');
    expect(() => buyFood(ctx, 'buyer', 'ferns', 1, { id: '100', createdAt: 1 })).toThrow('already in use');
    expect(() => buyFood(ctx, 'new', 'ferns', 2, { id: '100', createdAt: 1 })).toThrow('already in use');
    expect(lastFoodReceipt(ctx, 'new')).toBeNull();
    adminReset(ctx, 'buyer');
    expect(lastFoodReceipt(ctx, 'buyer')).toBeNull();
    expect(buyFood(ctx, 'buyer', 'ferns', 2, { id: '100', createdAt: 1 }).replay).toBe(true);
    expect(ctx.db.select().from(schema.users).get()?.cash).toBe(500);
    expect(lastFoodReceipt(ctx, 'buyer')).toBeNull();
    const replay = order('100');
    await routeInteraction(ctx, testRegistry, replay.asInteraction());
    expect(replay.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('already processed') });
    expect(replay.replies[0]).not.toMatchObject({ content: expect.stringContaining(`#${receiptId}`) });
  });
});
