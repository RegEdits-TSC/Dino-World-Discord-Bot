import { randomUUID } from 'node:crypto';
import { MessageFlags } from 'discord.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { schema } from '../src/core/db/index.js';
import { routeInteraction } from '../src/core/router.js';
import { beginDeletion, resolveDeletion } from '../src/modules/account/service.js';
import { adminReset } from '../src/modules/admin/service.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import { incubateEgg } from '../src/modules/hatchery/service.js';
import { hatchControlKey, parkControlKey } from '../src/modules/park/control-key.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { fakeButton, fakeSelect, makeCtx, testRegistry, type FakeInteraction } from './harness.js';

const user = '12345678901234567890';
const messageId = '1543210123456789100';
let ctx: ReturnType<typeof makeCtx>;
beforeEach(() => {
  ctx = makeCtx({ nowMs: 1_700_000_000_000 });
  Object.assign(ctx.config.modules, { park: true, daily: true, hatchery: true });
  getOrCreateUser(ctx, user, 'Keeper');
  ctx.db.update(schema.users).set({ starterPaddock: null }).run();
});
afterEach(() => { ctx.db.$client.close(); });

async function dispatch(i: FakeInteraction) {
  await routeInteraction(ctx, testRegistry, i.asInteraction(), dailyRouterHooks);
  return i;
}

async function reveal(count: number, ephemeral = false, beforeCrack?: () => void) {
  for (let j = 0; j < count; j++) {
    ctx.db.insert(schema.lots).values({ userId: user, type: 'paddock', kind: 'herbivore_paddock', name: 'Paddock' }).run();
  }
  const egg = ctx.db.insert(schema.eggs).values({
    userId: user, rarity: 'common', speciesId: 'triceratops', source: 'shop', obtainedAt: ctx.now(),
  }).returning().get();
  incubateEgg(ctx, user, egg.id, null);
  ctx.setNow(ctx.now() + 3_600_000);
  beforeCrack?.();
  const hatch = await dispatch(fakeButton({ user, messageId, ephemeral, guild: 'g',
    customId: `hatch:crack:${egg.id}`, createdTimestamp: ctx.now() }));
  expect(hatch.replyKinds?.[0]).toBe('update');
  const card = JSON.parse(JSON.stringify(hatch.replies[0]));
  const id: string = card.components[0].components[0].custom_id;
  expect(id.startsWith(['park:goto:lots:', 'park:assign:', 'park:assignpick:'][count])).toBe(true);
  expect(id).not.toContain(parkControlKey(ctx, user));
  expect(id.length).toBeLessThanOrEqual(100);
  return id;
}

function click(customId: string, overrides: Partial<Parameters<typeof fakeButton>[0]> = {}) {
  return fakeButton({ user, messageId, guild: 'g', ephemeral: false, createdTimestamp: ctx.now(), customId, ...overrides });
}

async function rejected(i: FakeInteraction, prompt = '/park view') {
  const total = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
  const before = total();
  const hooks = { preDispatch: vi.fn(), postDispatch: vi.fn() };
  await routeInteraction(ctx, testRegistry, i.asInteraction(), hooks);
  expect(hooks.preDispatch).not.toHaveBeenCalled();
  expect(hooks.postDispatch).not.toHaveBeenCalled();
  expect(total()).toBe(before);
  expect(i.replyKinds).toEqual(['reply']);
  expect(i.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining(prompt) });
  expect(i.replies[0]).not.toHaveProperty('components');
}

it('keeps the original park and lot snapshot if reset just after the hatch commits', async () => {
  const park = parkControlKey(ctx, user)!;
  const transaction = ctx.db.transaction.bind(ctx.db);
  const id = await reveal(1, false, () => {
    vi.spyOn(ctx.db, 'transaction').mockImplementationOnce((callback, options) => {
      const result = transaction(callback, options);
      adminReset(ctx, user);
      return result;
    });
  });
  expect(parkControlKey(ctx, user)).not.toBe(park);
  expect(id.split(':').at(-1)).toBe(hatchControlKey(ctx, park, messageId));
  await rejected(click(id));
});

it('checks again if the park changes while waiting for the assignment lock', async () => {
  const id = await reveal(1);
  const transaction = ctx.db.transaction.bind(ctx.db);
  vi.spyOn(ctx.db, 'transaction').mockImplementationOnce((callback, options) => {
    adminReset(ctx, user);
    return transaction(callback, options);
  });
  const response = await dispatch(click(id));
  expect(response.replyKinds).toEqual(['reply']);
  expect(response.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('/park view') });
  expect(ctx.db.select().from(schema.dailyQuests).all()).toEqual([]);
  expect(ctx.db.select().from(schema.seasonProgress).all()).toEqual([]);
});

for (const count of [0, 1, 2]) {
  it.each(['reset', 'delete', 'recreate'])('expires a hatch with ' + count + ' eligible paddocks after %s', async change => {
    const id = await reveal(count);
    if (change === 'reset') adminReset(ctx, user);
    else {
      resolveDeletion(ctx, user, beginDeletion(ctx, user)!, true);
      if (change === 'recreate') getOrCreateUser(ctx, user, 'New keeper');
    }
    ctx.setNow(ctx.now() + 10);
    await rejected(click(id));
    expect(ctx.db.select().from(schema.dailyQuests).all()).toEqual([]);
    expect(ctx.db.select().from(schema.seasonProgress).all()).toEqual([]);
  });

  it('checks origin and owner for ' + count + ' eligible paddocks before progress', async () => {
    const id = await reveal(count);
    getOrCreateUser(ctx, 'other', 'Other');
    await rejected(click(id, { user: 'other' }), 'Not your');
    await rejected(click(id, { messageId: 'other-message' }));
    await rejected(click(id.split(':').slice(0, -1).join(':')));
    await rejected(click(id + ':extra'));
    const disabled = click(id);
    Object.defineProperty(disabled.asInteraction(), 'component', { value: { disabled: true } });
    await rejected(disabled);
    const current = await dispatch(click(id));
    expect(current.replyKinds?.[0]).toBe('reply');
    expect(current.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    if (count === 1) expect(ctx.db.select().from(schema.dinos).get()?.lotId).toBe(1);
    else expect(JSON.stringify(current.replies[0])).toContain(count ? 'park:assignsel:' : 'park:build:');
  });
}

it.each([true, false])('expires a previously opened private picker after reset (private reveal %s)', async ephemeral => {
  const id = await reveal(2, ephemeral);
  const open = await dispatch(click(id, { ephemeral }));
  const menu = JSON.parse(JSON.stringify(open.replies[0])).components[0].components[0];
  const pick = (customId: string, privateMenu = true) => fakeSelect({
    user, customId, ephemeral: privateMenu, values: [menu.options[0].value], options: menu.options.map((o: { value: string }) => o.value),
  });
  await rejected(pick(menu.custom_id, false));
  await rejected(pick(`park:assignsel:${user}:1`));
  adminReset(ctx, user);
  await rejected(pick(menu.custom_id));
  expect(ctx.db.select().from(schema.dinos).get()).toBeUndefined();
});

it.each([true, false])('expires a picker after deleting a park with reused IDs (legacy account %s)', async legacy => {
  if (legacy) ctx.db.update(schema.users).set({ parkInstance: null }).run();
  const open = await dispatch(click(await reveal(2)));
  const menu = JSON.parse(JSON.stringify(open.replies[0])).components[0].components[0];
  const pick = () => fakeSelect({
    user, customId: menu.custom_id, ephemeral: true, values: [menu.options[0].value], options: [menu.options[0].value],
  });
  const dino = ctx.db.select().from(schema.dinos).get()!;
  const lots = ctx.db.select().from(schema.lots).all();
  resolveDeletion(ctx, user, beginDeletion(ctx, user)!, true);
  await rejected(pick());
  expect(getOrCreateUser(ctx, user, 'Returning').parkInstance).toBeTruthy();
  ctx.db.insert(schema.lots).values(lots).run();
  ctx.db.insert(schema.dinos).values(dino).run();
  await rejected(pick());
  expect(ctx.db.select().from(schema.dinos).get()?.lotId).toBeNull();
});

it('reports the current home even if the original hatch paddock is gone', async () => {
  const id = await reveal(1);
  ctx.db.update(schema.lots).set({ type: 'facility', kind: 'gene_lab' }).run();
  const home = ctx.db.insert(schema.lots).values({
    userId: user, type: 'paddock', kind: 'herbivore_paddock', name: 'New home',
  }).returning().get();
  ctx.db.update(schema.dinos).set({ lotId: home.id }).run();
  await rejected(click(id), 'Already assigned to lot #' + home.id);
});

it.each(['old menu', 'missing menu', 'unlisted option'])('keeps an existing park unchanged for a rejected %s', async reason => {
  const customId = 'park:legacy:' + user;
  const menu = fakeSelect({ user, customId, ephemeral: true, values: ['1'],
    componentIds: reason === 'missing menu' ? [] : [customId],
    options: reason === 'unlisted option' ? ['2'] : ['1'] });
  const hooks = { preDispatch: vi.fn(dailyRouterHooks.preDispatch!), postDispatch: vi.fn(dailyRouterHooks.postDispatch!) };
  const changes = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
  const before = changes();
  await routeInteraction(ctx, testRegistry, menu.asInteraction(), hooks);
  expect(menu.deferOpts).toHaveLength(1);
  expect(hooks.preDispatch).not.toHaveBeenCalled();
  expect(hooks.postDispatch).not.toHaveBeenCalled();
  expect(changes()).toBe(before);
  expect(ctx.db.select().from(schema.users).get()?.displayName).toBe('Keeper');
  expect(ctx.db.select().from(schema.seasonProgress).all()).toHaveLength(0);
});

it('keeps the private missing-park reply on an unknown legacy menu', async () => {
  resolveDeletion(ctx, user, beginDeletion(ctx, user)!, true);
  const menu = fakeSelect({ user, customId: 'park:legacy:' + user, ephemeral: true, values: ['1'], options: ['1'] });
  await dispatch(menu);
  expect(menu.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: 'This park is no longer available.' });
  expect(parkControlKey(ctx, user)).toBeUndefined();
});

it('keeps a legacy park private across restarts and expires its reveal on key rotation', async () => {
  ctx.db.update(schema.users).set({ parkInstance: null }).run();
  const park = parkControlKey(ctx, user)!;
  const original = randomUUID();
  ctx.config.token = original;
  const id = await reveal(0);
  ctx.config.token = randomUUID();
  await rejected(click(id));
  expect(parkControlKey(ctx, user)).toBe(park);
  ctx.config = { ...ctx.config, token: original };
  const open = await dispatch(click(id));
  const menu = JSON.parse(JSON.stringify(open.replies[0])).components[0].components[0];
  expect(menu.custom_id).toBe('park:build:' + user + ':' + park);
});

it('does not prepare a second assignment when the dinosaur already has a home', async () => {
  const id = await reveal(1);
  await dispatch(click(id));
  await rejected(click(id), 'Already assigned');
});
