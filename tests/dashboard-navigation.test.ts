import { MessageFlags, type ButtonInteraction } from 'discord.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { schema } from '../src/core/db/index.js';
import * as renderer from '../src/core/render/client.js';
import { routeInteraction } from '../src/core/router.js';
import { beginDeletion, resolveDeletion } from '../src/modules/account/service.js';
import { adminReset } from '../src/modules/admin/service.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import { parkControlKey } from '../src/modules/park/control-key.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { fakeButton, fakeCommand, fakeSelect, makeCtx, testRegistry, type FakeInteraction } from './harness.js';

const user = 'keeper';
let ctx: ReturnType<typeof makeCtx>;
beforeEach(() => {
  ctx = makeCtx({ nowMs: 1_700_000_000_000 });
  Object.assign(ctx.config.modules, { park: true, daily: true });
  vi.spyOn(renderer, 'renderPark').mockResolvedValue(Buffer.from([1]));
  getOrCreateUser(ctx, user, 'Keeper');
  ctx.db.insert(schema.lots).values({ userId: user, type: 'paddock', kind: 'carnivore_paddock', name: 'Paddock' }).run();
  for (let n = 0; n < 11; n++) {
    ctx.db.insert(schema.dinos).values({ userId: user, speciesId: 'velociraptor', hunger: 100, lastFedAt: ctx.now(), hatchedAt: ctx.now() }).run();
  }
  ctx.setNow(ctx.now() + 10);
});
afterEach(() => { vi.restoreAllMocks(); ctx.db.$client.close(); });

type Control = { custom_id: string; disabled?: boolean; options?: { value: string }[] };
function find(i: FakeInteraction, prefix: string): Control {
  const payload = i.replies[0] as { components: { toJSON(): { components: Control[] } }[] };
  const control = payload.components.flatMap(row => row.toJSON().components)
    .find(b => !b.disabled && b.custom_id.startsWith('park:' + prefix));
  expect(control, prefix).toBeDefined();
  return control!;
}
function click(c: Control, owner = user) {
  const opts = { user: owner, customId: c.custom_id, ephemeral: true, guild: 'g' };
  return c.options ? fakeSelect({ ...opts, options: c.options.map(o => o.value), values: [c.options[0].value] })
    : fakeButton(opts);
}
async function run(i: FakeInteraction) {
  await routeInteraction(ctx, testRegistry, i.asInteraction(), dailyRouterHooks);
  return i;
}
async function controls() {
  const home = await run(fakeCommand({ name: 'park', sub: 'view', user, guild: 'g', createdTimestamp: ctx.now() }));
  const animals = find(home, 'tab:keeper:animals');
  const lots = find(home, 'tab:keeper:lots');
  const prestige = find(home, 'tab:keeper:prestige');
  const a = await run(click(animals));
  const l = await run(click(lots));
  const p = await run(click(prestige));
  const roster = find(a, 'goto:roster');
  const build = find(l, 'build:');
  const upgrade = find(l, 'upgrade:');
  return [animals, lots, prestige, find(a, 'tab:keeper:park'), roster, find(p, 'goto:landmark'), find(p, 'goto:guests'),
    find(await run(click(roster)), 'dinos:'), build, upgrade,
    find(await run(click(build)), 'buildno:'), find(await run(click(upgrade)), 'upgno:')];
}

async function expired(i: FakeInteraction, message = '/park view') {
  const total = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
  const before = total();
  const hooks = { preDispatch: vi.fn(), postDispatch: vi.fn() };
  await routeInteraction(ctx, testRegistry, i.asInteraction(), hooks);
  expect(total()).toBe(before);
  expect(hooks.preDispatch).not.toHaveBeenCalled();
  expect(hooks.postDispatch).not.toHaveBeenCalled();
  expect(i.replyKinds).toEqual(['reply']);
  expect(i.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining(message) });
  expect(i.replies[0]).not.toHaveProperty('components');
}

it.each(['reset', 'deleted', 'recreated'])('expires every dashboard route when the park is %s', async change => {
  const original = await controls();
  if (change === 'reset') adminReset(ctx, user);
  else {
    resolveDeletion(ctx, user, beginDeletion(ctx, user)!, true);
    if (change === 'recreated') getOrCreateUser(ctx, user, 'Replacement');
  }
  ctx.setNow(ctx.now() + 10);
  for (const c of original) await expired(click(c));
  if (change === 'deleted') expect(ctx.db.select().from(schema.users).get()).toBeUndefined();
  else {
    const home = await run(fakeCommand({ name: 'park', sub: 'view', user, guild: 'g', createdTimestamp: ctx.now() }));
    const lots = await run(click(find(home, 'tab:keeper:lots')));
    expect(find(lots, 'build:').custom_id).toContain(parkControlKey(ctx, user));
  }
});

it('binds every current route, including roster pages and both Cancel buttons, before progress', async () => {
  const key = parkControlKey(ctx, user)!;
  for (const c of await controls()) {
    expect(c.custom_id).toContain(key);
    const current = await run(click(c));
    expect(current.replies[0]).toHaveProperty('embeds');
    await expired(click({ ...c, custom_id: c.custom_id.replace(':' + key, '') }));
    await expired(click({ ...c, custom_id: c.custom_id + ':extra' }));
    await expired(click(c, 'other'), 'Not your');
    const disabled = click(c);
    Object.defineProperty(disabled.asInteraction(), 'component', { value: { disabled: true } });
    await expired(disabled);
  }
});

it('checks again after Discord acknowledges a Park tab', async () => {
  const park = (await controls())[3];
  const i = click(park);
  const interaction = i.asInteraction() as ButtonInteraction;
  const ack = interaction.deferUpdate.bind(interaction);
  Object.assign(interaction, { deferUpdate: async () => { await ack(); adminReset(ctx, user); } });
  const hooks = { preDispatch: vi.fn(), postDispatch: vi.fn() };
  await routeInteraction(ctx, testRegistry, interaction, hooks);
  expect(i.replyKinds).toEqual(['followUp']);
  expect(i.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('/park view') });
  expect(i.replies[0]).not.toHaveProperty('components');
  expect(hooks.preDispatch).not.toHaveBeenCalled();
  expect(hooks.postDispatch).not.toHaveBeenCalled();
});

it('checks the clicked message and selected option before preparing a valid park', async () => {
  const cards = await controls();
  const tab = cards.find(c => c.custom_id.startsWith('park:tab:'))!;
  const menu = cards.find(c => c.custom_id.startsWith('park:build:'))!;
  const hooks = { preDispatch: vi.fn(), postDispatch: vi.fn() };
  const total = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
  const before = total();
  for (const i of [
    fakeButton({ user, customId: tab.custom_id, componentIds: [] }),
    fakeSelect({ user, customId: menu.custom_id, values: ['gene_lab'], options: ['herbivore_paddock'] }),
  ]) {
    await routeInteraction(ctx, testRegistry, i.asInteraction(), hooks);
    expect(i.replies).toEqual([]);
  }
  expect(total()).toBe(before);
  expect(hooks.preDispatch).not.toHaveBeenCalled();
  expect(hooks.postDispatch).not.toHaveBeenCalled();
});
