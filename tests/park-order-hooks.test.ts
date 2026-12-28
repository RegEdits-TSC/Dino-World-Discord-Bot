import { SEASON_DAYS } from '../src/core/world.js';
import { parkControlKey } from '../src/modules/park/control-key.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { schema } from '../src/core/db/index.js';
import { readStat } from '../src/core/stats.js';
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
  if (action === 'Prestige') return fakeButton({ user, customId: `park:goto:landmark:u1:${parkControlKey(ctx, 'u1')}`, ephemeral: true });
  const lot = action.includes('upgrade') ? buildLot(ctx, user, kind) : undefined;
  if (action.startsWith('menu')) {
    return fakeSelect({ user, ephemeral: true, customId: `park:${lot ? 'upgrade' : 'build'}:u1:${parkControlKey(ctx, user)}`,
      values: [lot ? `${lot.id}:${lot.level}` : kind] });
  }
  const slash = action.includes('landmark') ? fakeCommand({ user, name: 'park', sub: 'landmark' })
    : lot ? fakeCommand({ user, name: 'upgrade', options: { lot: lot.id } })
      : fakeCommand({ user, name: 'build', options: { kind } });
  const cancel = action.startsWith('cancel');
  if (!action.startsWith('buy') && !cancel) return slash;
  await routeInteraction(ctx, testRegistry, slash.asInteraction());
  const id = JSON.parse(JSON.stringify(slash.replies[0])).components[0].components[cancel ? 1 : 0].custom_id;
  return fakeButton({ user, customId: id, ephemeral: true });
}

const actions = ['landmark', 'Prestige', 'buy landmark', 'build', 'upgrade', 'menu build', 'menu upgrade', 'buy build', 'buy upgrade',
  'replacement preview', 'buy replacement', 'cancel build', 'cancel upgrade'];

it.each(['park:buildyes:u1:herbivore_paddock:0', 'park:starteryes:u1:herbivore_paddock:0:outdated'])(
  'only asks to reopen Lots for retired %s', async customId => {
    adminReset(ctx, user);
    const before = ctx.db.select().from(schema.users).get();
    const card = fakeButton({ user, customId, ephemeral: true });
    await routeInteraction(ctx, testRegistry, card.asInteraction(), dailyRouterHooks);
    expect(card.replies[0]).toMatchObject({ content: expect.stringContaining('fresh build quote') });
    expect(ctx.db.select().from(schema.users).get()).toEqual(before);
    expect(ctx.db.select().from(schema.dailyQuests).all()).toHaveLength(0);
    expect(ctx.db.select().from(schema.seasonProgress).all()).toHaveLength(0);
  },
);

it.each(['buy build', 'buy upgrade', 'buy replacement'])('retries a missed daily baseline before counting %s', async action => {
  const card = await order(action);
  const stat = action === 'buy upgrade' ? 'lots_upgraded' : 'lots_built';
  const before = readStat(ctx, user, stat);
  let attempts = 0;
  ctx.db.$client.function('first_try', () => ++attempts === 1 ? 1 : 0);
  ctx.db.$client.exec(`
    CREATE TRIGGER fail_once BEFORE INSERT ON daily_quests WHEN first_try()
      BEGIN SELECT RAISE(ABORT, 'temporary board failure'); END;
    CREATE TRIGGER require_board BEFORE INSERT ON user_stats WHEN NOT EXISTS (SELECT 1 FROM daily_quests)
      BEGIN SELECT RAISE(ABORT, 'stat before baseline'); END;
  `);
  await routeInteraction(ctx, testRegistry, card.asInteraction(), dailyRouterHooks);
  expect(card.replyKinds?.[0]).toBe('update');
  expect(attempts).toBeGreaterThan(1);
  expect(readStat(ctx, user, stat)).toBe(before + 1);
  expect(ctx.db.select().from(schema.dailyQuests).get()).toBeDefined();
});

it.each(actions.filter(a => a.startsWith('buy')))('skips both hooks when cash no longer covers %s', async action => {
  const rollover = 691 * SEASON_DAYS * 86_400_000;
  ctx.setNow(rollover - 60_000);
  const card = await order(action);
  ctx.db.update(schema.users).set({ cash: 1 }).run();
  const state = () => [schema.users, schema.lots, schema.txLog, schema.seasonProgress, schema.dailyQuests]
    .map(table => ctx.db.select().from(table).all());
  const before = state();
  ctx.setNow(rollover + 60_000);
  const preDispatch = vi.fn(dailyRouterHooks.preDispatch!);
  const postDispatch = vi.fn(dailyRouterHooks.postDispatch!);
  await routeInteraction(ctx, testRegistry, card.asInteraction(), { preDispatch, postDispatch });
  expect(card.replies[0]).toMatchObject({ content: expect.stringContaining('short') });
  expect(postDispatch).not.toHaveBeenCalled();
  expect(preDispatch).not.toHaveBeenCalled();
  expect(state()).toEqual(before);
});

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

it.each(['cancel build', 'cancel upgrade', 'menu build', 'menu upgrade'])(
  'keeps the original park when reset starts inside the outgoing %s edit', async action => {
    const interaction = (await order(action)).asInteraction();
    if (!interaction.isButton() && !interaction.isStringSelectMenu()) throw new Error('Expected an edit');
    const update = vi.spyOn(interaction, 'update').mockImplementationOnce(async () => {
      ctx.setNow(ctx.now() + 10);
      adminReset(ctx, user);
      return {} as never;
    });
    await routeInteraction(ctx, testRegistry, interaction, dailyRouterHooks);
    expect(update).toHaveBeenCalledOnce();
    expect(ctx.db.select().from(schema.dailyQuests).all()).toHaveLength(0);
    expect(ctx.db.select().from(schema.seasonProgress).all()).toHaveLength(0);
  },
);

it('prepares a first-time landmark park before replying without attaching a late refresh', async () => {
  const card = fakeCommand({ user: 'new', name: 'park', sub: 'landmark' });
  const postDispatch = vi.fn(dailyRouterHooks.postDispatch!);
  await routeInteraction(ctx, testRegistry, card.asInteraction(), { ...dailyRouterHooks, postDispatch });
  expect(card.replies[0]).toBeDefined();
  expect(ctx.db.select().from(schema.dailyQuests).get()?.userId).toBe('new');
  expect(ctx.db.select().from(schema.seasonProgress).get()?.userId).toBe('new');
  expect(postDispatch).not.toHaveBeenCalled();
});

it.each(actions)('ignores the delayed %s reply after a reset', async action => {
  const card = await order(action);
  // Fake Discord records the outgoing receipt synchronously, then yields at the first await.
  const pending = routeInteraction(ctx, testRegistry, card.asInteraction(), dailyRouterHooks);
  expect(card.replies[0]).toBeDefined();
  if (/^(buy|menu|cancel) /.test(action)) expect(card.replyKinds?.[0]).toBe('update');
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
