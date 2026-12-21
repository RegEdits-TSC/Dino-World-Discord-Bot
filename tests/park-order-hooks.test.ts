import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { schema } from '../src/core/db/index.js';
import { routeInteraction } from '../src/core/router.js';
import { adminReset } from '../src/modules/admin/service.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import { buildLot, getOrCreateUser } from '../src/modules/park/service.js';
import { fakeButton, fakeCommand, fakeSelect, makeCtx, testRegistry } from './harness.js';

const user = 'u1';
const kind = 'herbivore_paddock';
let ctx: ReturnType<typeof makeCtx>;
beforeEach(() => {
  ctx = makeCtx({ nowMs: 1_000_000 });
  ctx.config.modules.park = true;
  ctx.config.modules.daily = true;
  getOrCreateUser(ctx, user, 'Keeper');
  ctx.economy.apply(user, { cash: 20_000_000 }, 'fixture', 0);
});
afterEach(() => ctx.db.$client.close());

async function order(action: string) {
  if (action.includes('replacement')) {
    ctx.db.update(schema.users).set({ ratingHighWater: 950 }).run();
    for (let i = 0; i < 10; i++) buildLot(ctx, user, kind);
    const slash = fakeCommand({ user, name: 'build', options: { kind: 'gene_lab' } });
    await routeInteraction(ctx, testRegistry, slash.asInteraction());
    const menu = JSON.parse(JSON.stringify(slash.replies[0])).components[0].components[0];
    const pick = fakeSelect({ user, ephemeral: true, customId: menu.custom_id, values: [menu.options[0].value] });
    if (action === 'replacement preview') return pick;
    await routeInteraction(ctx, testRegistry, pick.asInteraction());
    const id = JSON.parse(JSON.stringify(pick.replies[0])).components[0].components[0].custom_id;
    return fakeButton({ user, customId: id, ephemeral: true });
  }
  if (action === 'Prestige') return fakeButton({ user, customId: 'park:goto:landmark:u1', ephemeral: true });
  const lot = action.includes('upgrade') ? buildLot(ctx, user, kind) : undefined;
  if (action.startsWith('menu')) {
    return fakeSelect({ user, ephemeral: true, customId: lot ? 'park:upgrade:u1' : 'park:build:u1',
      values: [lot ? `${lot.id}:${lot.level}` : kind] });
  }
  const slash = action.includes('landmark') ? fakeCommand({ user, name: 'park', sub: 'landmark' })
    : lot ? fakeCommand({ user, name: 'upgrade', options: { lot: lot.id } })
      : fakeCommand({ user, name: 'build', options: { kind } });
  if (!action.startsWith('buy')) return slash;
  await routeInteraction(ctx, testRegistry, slash.asInteraction());
  const id = JSON.parse(JSON.stringify(slash.replies[0])).components[0].components[0].custom_id;
  return fakeButton({ user, customId: id, ephemeral: true });
}

const actions = ['landmark', 'Prestige', 'buy landmark', 'build', 'upgrade', 'menu build', 'menu upgrade', 'buy build', 'buy upgrade',
  'replacement preview', 'buy replacement'];

it.each(actions.filter(a => a.startsWith('buy')))('does not start progress on a reset park from an old %s quote', async action => {
  const card = await order(action);
  ctx.setNow(ctx.now() + 10);
  adminReset(ctx, user);
  const before = ctx.db.select().from(schema.users).get();
  await routeInteraction(ctx, testRegistry, card.asInteraction(), dailyRouterHooks);
  expect(card.replies[0]).toBeDefined();
  expect(ctx.db.select().from(schema.users).get()).toEqual(before);
  expect(ctx.db.select().from(schema.dailyQuests).all()).toHaveLength(0);
  expect(ctx.db.select().from(schema.seasonProgress).all()).toHaveLength(0);
});

it.each(actions)('ignores the delayed %s reply after a reset', async action => {
  const card = await order(action);
  // Fake Discord records the outgoing receipt synchronously, then yields at the first await.
  const pending = routeInteraction(ctx, testRegistry, card.asInteraction(), dailyRouterHooks);
  expect(card.replies[0]).toBeDefined();
  if (action.startsWith('buy') || action.startsWith('menu')) expect(card.replyKinds?.[0]).toBe('update');
  expect(ctx.db.select().from(schema.seasonProgress).get()).toBeDefined();
  ctx.setNow(ctx.now() + 10);
  adminReset(ctx, user);
  await pending;
  expect(ctx.db.select().from(schema.dailyQuests).all()).toHaveLength(0);
  expect(ctx.db.select().from(schema.seasonProgress).all()).toHaveLength(0);
});

it.each(actions)('still refreshes the same park after %s', async action => {
  const card = await order(action);
  const postDispatch = vi.fn(dailyRouterHooks.postDispatch!);
  await routeInteraction(ctx, testRegistry, card.asInteraction(), { ...dailyRouterHooks, postDispatch });
  expect(postDispatch).toHaveBeenCalledOnce();
  expect(postDispatch.mock.calls[0][2].park).toBeTruthy();
});
