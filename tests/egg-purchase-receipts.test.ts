import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageFlags, type ButtonInteraction } from 'discord.js';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { fakeButton, fakeCommand, makeCtx, testRegistry } from './harness.js';
import { createDb, schema } from '../src/core/db/index.js';
import { routeInteraction } from '../src/core/router.js';
import { readStat } from '../src/core/stats.js';
import { MYTHIC_UNLOCK_RATING } from '../src/data/progression.js';
import { MYTHIC_SHARD_COST } from '../src/data/sell.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { buyEgg, eggPriceAt } from '../src/modules/shop/service.js';

const nowMs = 17 * 86_400_000;
type TestCtx = ReturnType<typeof makeCtx>;

async function card(ctx: TestCtx, kind: 'shop' | 'mythic') {
  const opener = kind === 'shop'
    ? fakeButton({ customId: 'shop:again:u1:common', user: 'u1' })
    : fakeCommand({ name: 'mythic', user: 'u1', options: { species: 'indominus' } });
  await routeInteraction(ctx, testRegistry, opener.asInteraction());
  const payload = opener.replies[0] as { components: Array<{ toJSON(): { components: Array<{ custom_id: string }> } }> };
  return payload.components[0].toJSON().components[0].custom_id;
}

describe.each(['shop', 'mythic'] as const)('%s durable egg purchase', kind => {
  it('records one confirmed sale across simultaneous clicks, a failed Discord update and a restart', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'dw-egg-receipt-'));
    const file = join(scratch, 'synthetic.db');
    let ctx = makeCtx({ nowMs, db: createDb(file) });
    try {
      getOrCreateUser(ctx, 'u1', 'Reg');
      ctx.db.update(schema.users).set({ ratingHighWater: MYTHIC_UNLOCK_RATING, cash: 5000, shards: 2000 }).run();
      const customId = await card(ctx, kind);
      const messageId = 'first-card';
      const clicks = [1, 2].map(() => fakeButton({ customId, messageId, user: 'u1' }));
      vi.spyOn(clicks[0].asInteraction() as ButtonInteraction, 'update').mockRejectedValueOnce(new Error('receipt unavailable'));
      await Promise.all(clicks.map(b => routeInteraction(ctx, testRegistry, b.asInteraction())));
      const eggs = ctx.db.select().from(schema.eggs).all();
      expect(eggs).toHaveLength(1);
      const eggId = eggs[0].id;
      expect(clicks[0].replies[0]).toMatchObject({ content: expect.stringContaining(`Purchase recorded for egg #${eggId}`), flags: MessageFlags.Ephemeral });
      const alreadyUsed = { content: expect.stringContaining(`already used for egg #${eggId}`), flags: MessageFlags.Ephemeral };
      expect(clicks[1].replies[0]).toMatchObject(alreadyUsed);
      const charge = kind === 'shop' ? { cashDelta: -eggPriceAt('common', nowMs), shardsDelta: 0 }
        : { cashDelta: 0, shardsDelta: -MYTHIC_SHARD_COST };
      const wallet = { cash: 5000 + charge.cashDelta, shards: 2000 + charge.shardsDelta };
      expect(ctx.db.select().from(schema.users).get()).toMatchObject(wallet);
      expect(ctx.db.select().from(schema.txLog).where(eq(schema.txLog.purchaseMessageId, messageId)).all())
        .toEqual([expect.objectContaining({ ...charge, userId: 'u1', purchasedEggId: eggId })]);
      expect(readStat(ctx, 'u1', 'shop_purchases')).toBe(1);
      ctx.db.delete(schema.eggs).run(); // historical receipt outlives the purchased egg
      ctx.db.$client.close();
      ctx = makeCtx({ nowMs: nowMs + 86_400_000, db: createDb(file) });
      const retry = fakeButton({ customId, messageId, user: 'u1' });
      vi.spyOn(retry.asInteraction() as ButtonInteraction, 'reply').mockRejectedValueOnce(new Error('duplicate receipt unavailable'));
      await routeInteraction(ctx, testRegistry, retry.asInteraction());
      expect(retry.replies[0]).toMatchObject({ content: expect.stringContaining(`Purchase recorded for egg #${eggId}`), flags: MessageFlags.Ephemeral });
      expect(ctx.db.select().from(schema.users).get()).toMatchObject(wallet);
      expect(ctx.db.select().from(schema.eggs).all()).toHaveLength(0);
      expect(readStat(ctx, 'u1', 'shop_purchases')).toBe(1);
      ctx.setNow(nowMs);
      const fresh = fakeButton({ customId: await card(ctx, kind), messageId: 'second-card', user: 'u1' });
      await routeInteraction(ctx, testRegistry, fresh.asInteraction());
      expect(fresh.replyKinds).toEqual(['update']);
      expect(readStat(ctx, 'u1', 'shop_purchases')).toBe(2);
      expect(ctx.db.select().from(schema.users).get()).toMatchObject({ cash: wallet.cash + charge.cashDelta, shards: wallet.shards + charge.shardsDelta });
    } finally {
      if (ctx.db.$client.open) ctx.db.$client.close();
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

it('rolls back the wallet, inventory and receipt together when the purchase statistic fails', () => {
  const ctx = makeCtx({ nowMs });
  try {
    const original = getOrCreateUser(ctx, 'u1', 'Reg');
    const initialLedger = ctx.db.select().from(schema.txLog).all();
    const quote = { messageId: 'retry-card', price: eggPriceAt('common', nowMs) };
    ctx.db.$client.exec("CREATE TRIGGER fail_stat BEFORE INSERT ON user_stats BEGIN SELECT RAISE(ABORT, 'synthetic stat failure'); END");
    let cause: unknown;
    try { buyEgg(ctx, 'u1', 'common', quote); }
    catch (err) { cause = (err as Error).cause ?? err; }
    expect(cause).toMatchObject({ message: expect.stringContaining('synthetic stat failure') });
    expect(ctx.db.select().from(schema.users).get()?.cash).toBe(original.cash);
    expect(ctx.db.select().from(schema.eggs).all()).toEqual([]);
    expect(ctx.db.select().from(schema.txLog).all()).toEqual(initialLedger);
    expect(readStat(ctx, 'u1', 'shop_purchases')).toBe(0);
    ctx.db.$client.exec('DROP TRIGGER fail_stat');
    expect(buyEgg(ctx, 'u1', 'common', quote).rarity).toBe('common');
  } finally { ctx.db.$client.close(); }
});

it.each(['shop:againyes:u1:common:500', 'mythic:confirm:indominus'])('expires the old card %s before touching the wallet', async customId => {
  const ctx = makeCtx();
  try {
    getOrCreateUser(ctx, 'u1', 'Reg');
    const b = fakeButton({ customId, user: 'u1' });
    await routeInteraction(ctx, testRegistry, b.asInteraction());
    expect(b.replies[0]).toMatchObject({ content: expect.stringContaining('expired'), flags: MessageFlags.Ephemeral });
    expect(ctx.db.select().from(schema.eggs).all()).toEqual([]);
    expect(readStat(ctx, 'u1', 'shop_purchases')).toBe(0);
  } finally { ctx.db.$client.close(); }
});
