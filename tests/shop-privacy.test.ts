import { MessageFlags } from 'discord.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { schema } from '../src/core/db/index.js';
import { rarityEmoji } from '../src/core/emojis.js';
import { routeInteraction } from '../src/core/router.js';
import { readStat } from '../src/core/stats.js';
import { SEASON_DAYS } from '../src/core/world.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import { getOrCreateUser, openParkFromHub } from '../src/modules/park/service.js';
import { dailyEggOffers, eggPriceAt, lastFoodReceipt } from '../src/modules/shop/service.js';
import { fakeCommand, makeCtx, testRegistry } from './harness.js';

const user = 'buyer';
const rollover = 691 * SEASON_DAYS * 86_400_000;
let ctx: ReturnType<typeof makeCtx>;
beforeEach(() => {
  ctx = makeCtx({ nowMs: rollover - 60_000 });
  Object.assign(ctx.config.modules, { shop: true, daily: true, park: true, hub: true, hatchery: true });
});
afterEach(() => ctx.db.$client.close());

async function readShop(sub: 'view' | 'receipt') {
  const cmd = fakeCommand({ name: 'shop', sub, user, guild: 'g', createdTimestamp: ctx.now() });
  const preDispatch = vi.fn(dailyRouterHooks.preDispatch!);
  const postDispatch = vi.fn(dailyRouterHooks.postDispatch!);
  const changes = () => ctx.db.$client.prepare('SELECT total_changes() AS n').get();
  const before = changes();
  await routeInteraction(ctx, testRegistry, cmd.asInteraction(), { preDispatch, postDispatch });
  expect(cmd.replies).toHaveLength(1);
  expect(cmd.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
  expect(preDispatch).not.toHaveBeenCalled();
  expect(postDispatch).not.toHaveBeenCalled();
  expect(changes()).toEqual(before);
  return cmd.replies[0];
}

it('shows starter offers without creating a park', async () => {
  const card = await readShop('view');
  const eggs = (card as { embeds: { data: { fields: { value: string }[] } }[] }).embeds[0].data.fields[1].value;
  expect(eggs).toEqual(dailyEggOffers(0, ctx.now()).map(r =>
    `• ${rarityEmoji(r)}${r} egg — ${eggPriceAt(r, ctx.now()).toLocaleString()} cash`).join('\n'));
  expect(await readShop('receipt')).toMatchObject({ content: expect.stringContaining('no recorded food purchases') });
  expect(ctx.db.select().from(schema.users).all()).toEqual([]);
});

it.each(['view', 'receipt'] as const)('keeps the first-season head start through /shop %s', async sub => {
  getOrCreateUser(ctx, user, 'Saved name');
  ctx.db.update(schema.users).set({ ratingHighWater: 400 }).run();
  await readShop(sub);
  expect(ctx.db.select().from(schema.users).get()?.displayName).toBe('Saved name');
  expect(ctx.db.select().from(schema.dailyQuests).all()).toEqual([]);
  expect(ctx.db.select().from(schema.seasonProgress).all()).toEqual([]);
  ctx.setNow(rollover + 60_000);
  const cmd = fakeCommand({ name: 'daily', user, createdTimestamp: ctx.now() });
  await routeInteraction(ctx, testRegistry, cmd.asInteraction(), dailyRouterHooks);
  expect(ctx.db.select().from(schema.seasonProgress).all()).toMatchObject([{ seasonIndex: 691, headStart: 16 }]);
});

it.each(['food', 'egg'])('keeps the direct %s receipt private and counts the purchase once', async sub => {
  const start = 13 * 86_400_000;
  ctx.setNow(start);
  openParkFromHub(ctx, user, 'Keeper', start);
  ctx.db.update(schema.users).set({ cash: 5_000 }).run();
  ctx.setNow(start + 1_000);
  const order = () => fakeCommand({ name: 'shop', sub, user, guild: 'g', interactionId: 'same-order',
    createdTimestamp: ctx.now(), options: sub === 'food' ? { item: 'ferns', units: 2 } : { rarity: 'common' } });
  const cmd = order();
  await routeInteraction(ctx, testRegistry, cmd.asInteraction(), dailyRouterHooks);
  expect(cmd.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, embeds: [expect.anything()] });
  if (sub === 'egg') {
    expect(cmd.replies[0]).toMatchObject({ components: [expect.anything(), expect.anything()] });
  } else {
    expect(await readShop('receipt')).toMatchObject({ content: expect.stringContaining('Food receipt #') });
  }
  const retry = order();
  await routeInteraction(ctx, testRegistry, retry.asInteraction(), dailyRouterHooks);
  expect(retry.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
  const cost = sub === 'food' ? lastFoodReceipt(ctx, user)!.total : eggPriceAt('common', ctx.now());
  expect(ctx.db.select().from(schema.users).get()?.cash).toBe(5_000 - cost);
  expect(readStat(ctx, user, 'shop_purchases')).toBe(1);
  expect(readStat(ctx, user, 'shop_season_credits')).toBe(1);
});
