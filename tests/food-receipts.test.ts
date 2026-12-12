import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageFlags } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';
import { createDb, schema } from '../src/core/db/index.js';
import { routeInteraction } from '../src/core/router.js';
import { readStat } from '../src/core/stats.js';
import { adminReset } from '../src/modules/admin/service.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { buyFood, lastFoodReceipt } from '../src/modules/shop/service.js';
import { fakeCommand, makeCtx, testRegistry } from './harness.js';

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
      getOrCreateUser(first, 'buyer', 'Buyer');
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

  it('uses a private follow-up if Discord already acknowledged the first reply', async () => {
    const ctx = makeCtx();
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
    await routeInteraction(ctx, testRegistry, order('100').asInteraction());
    const lookup = fakeCommand({ name: 'shop', sub: 'receipt', user: 'buyer' });
    vi.spyOn(lookup.asChatInput(), 'reply').mockRejectedValueOnce(new Error('private payload'));
    await routeInteraction(ctx, testRegistry, lookup.asInteraction());
    expect(lookup.replies[0]).toEqual({ flags: MessageFlags.Ephemeral, content: 'Could not display your receipt. Try `/shop receipt` again.' });
    expect(readStat(ctx, 'buyer', 'shop_purchases')).toBe(1);
  });

  it('acknowledges a paid order after its food leaves the catalogue', async () => {
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'buyer', 'Buyer');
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
    getOrCreateUser(ctx, 'buyer', 'Buyer');
    const legacy = buyFood(ctx, 'buyer', 'fish', 1);
    expect(lastFoodReceipt(ctx, 'buyer')).toMatchObject({ id: legacy.receiptId, name: 'Fish', total: 12 });
    const { receiptId } = buyFood(ctx, 'buyer', 'ferns', 2, '100');
    ctx.economy.reverse(receiptId, 10);
    expect(buyFood(ctx, 'buyer', 'ferns', 2, '100')).toMatchObject({ receiptId, replay: true });
    expect(() => buyFood(ctx, 'buyer', 'fish', 2, '100')).toThrow('already in use');
    expect(() => buyFood(ctx, 'buyer', 'ferns', 1, '100')).toThrow('already in use');
    expect(() => buyFood(ctx, 'new', 'ferns', 2, '100')).toThrow('already in use');
    expect(lastFoodReceipt(ctx, 'new')).toBeNull();
    adminReset(ctx, 'buyer');
    expect(lastFoodReceipt(ctx, 'buyer')).toBeNull();
    expect(buyFood(ctx, 'buyer', 'ferns', 2, '100').replay).toBe(true);
    expect(ctx.db.select().from(schema.users).get()?.cash).toBe(500);
    expect(lastFoodReceipt(ctx, 'buyer')).toBeNull();
    const replay = order('100');
    await routeInteraction(ctx, testRegistry, replay.asInteraction());
    expect(replay.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('already processed') });
    expect(replay.replies[0]).not.toMatchObject({ content: expect.stringContaining(`#${receiptId}`) });
  });
});
