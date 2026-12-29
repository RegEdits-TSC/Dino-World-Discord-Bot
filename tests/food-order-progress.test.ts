import { MessageFlags } from 'discord.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Ctx } from '../src/core/context.js';
import { schema } from '../src/core/db/index.js';
import { routeInteraction } from '../src/core/router.js';
import { readStat } from '../src/core/stats.js';
import { SEASON_DAYS } from '../src/core/world.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import { openParkFromHub } from '../src/modules/park/service.js';
import { lastFoodReceipt } from '../src/modules/shop/service.js';
import { fakeCommand, makeCtx, testRegistry } from './harness.js';

const user = 'buyer';
const rollover = 691 * SEASON_DAYS * 86_400_000;
let ctx: ReturnType<typeof makeCtx>;
beforeEach(() => {
  ctx = makeCtx({ nowMs: rollover - 60_000 });
  Object.assign(ctx.config.modules, { shop: true, daily: true, park: true, hub: true, hatchery: true });
});
afterEach(() => ctx.db.$client.close());

it.each(['replay', 'shortfall', 'invalid'] as const)('keeps food orders passive across rollover (%s)', async mode => {
  expect(openParkFromHub(ctx, user, 'Keeper', ctx.now() - 1_000)).toBe(true);
  ctx.db.update(schema.users).set({ cash: mode === 'shortfall' ? 1 : 5_000 }).run();
  const order = () => fakeCommand({ name: 'shop', sub: 'food', user, interactionId: 'first-food',
    createdTimestamp: mode === 'replay' ? rollover - 60_000 : ctx.now(),
    options: { item: mode === 'invalid' ? 'retired' : 'ferns', units: 2 } });
  if (mode === 'replay') await routeInteraction(ctx, testRegistry, order().asInteraction(), dailyRouterHooks);
  ctx.db.update(schema.users).set({ displayName: 'Keep this name' }).run();
  const snapshot = () => ({
    park: ctx.db.select().from(schema.users).get(),
    seasons: ctx.db.select().from(schema.seasonProgress).all(),
    quests: ctx.db.select().from(schema.dailyQuests).all(),
    food: ctx.economy.getFoodInventory(user),
    receipt: lastFoodReceipt(ctx, user),
    count: readStat(ctx, user, 'shop_purchases'),
  });
  const before = snapshot();
  ctx.setNow(rollover + 60_000);
  const hooks = { preDispatch: vi.fn(dailyRouterHooks.preDispatch!), postDispatch: vi.fn(dailyRouterHooks.postDispatch!) };
  const cmd = order();
  await routeInteraction(ctx, testRegistry, cmd.asInteraction(), hooks);
  const message = { replay: 'already processed', shortfall: 'Not enough cash', invalid: 'Unknown food' }[mode];
  expect(cmd.replies[0]).toMatchObject({ content: expect.stringContaining(message), flags: MessageFlags.Ephemeral });
  expect(hooks.preDispatch).not.toHaveBeenCalled();
  expect(hooks.postDispatch).not.toHaveBeenCalled();
  expect(snapshot()).toEqual(before);
});

it('prepares progress once inside the successful food transaction before counting the purchase', async () => {
  expect(openParkFromHub(ctx, user, 'Keeper', ctx.now() - 1_000)).toBe(true);
  ctx.setNow(rollover + 60_000);
  const cmd = fakeCommand({ name: 'shop', sub: 'food', user, interactionId: 'new-food',
    createdTimestamp: ctx.now(), options: { item: 'ferns', units: 2 } });
  const seen: Array<[boolean, number, number]> = [];
  const hooks = {
    preDispatch: (op: Ctx, id: string) => {
      seen.push([op.db.$client.inTransaction, op.now(), readStat(op, id, 'shop_purchases')]);
      return dailyRouterHooks.preDispatch!(op, id);
    },
    postDispatch: vi.fn(dailyRouterHooks.postDispatch!),
  };
  await routeInteraction(ctx, testRegistry, cmd.asInteraction(), hooks);
  expect(seen).toEqual([[true, ctx.now(), 0]]);
  expect(hooks.postDispatch).toHaveBeenCalledTimes(1);
  expect(lastFoodReceipt(ctx, user)).toMatchObject({ units: 2, at: ctx.now() });
  expect(readStat(ctx, user, 'shop_purchases')).toBe(1);
  expect(readStat(ctx, user, 'shop_season_credits')).toBe(1);
});
