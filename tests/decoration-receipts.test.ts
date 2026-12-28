import { MessageFlags } from 'discord.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { schema } from '../src/core/db/index.js';
import { routeInteraction } from '../src/core/router.js';
import { formatParkRating } from '../src/data/progression.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import { liveRating } from '../src/modules/park/rating.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { fakeCommand, makeCtx, testRegistry } from './harness.js';

const user = 'keeper';
let ctx: ReturnType<typeof makeCtx>;
beforeEach(() => {
  ctx = makeCtx({ nowMs: 1_700_000_000_000 });
  Object.assign(ctx.config.modules, { park: true, daily: true });
  getOrCreateUser(ctx, user, 'Keeper');
  ctx.db.update(schema.users).set({ cash: 1500, parkRating: 800, ratingHighWater: 900 }).run();
});
afterEach(() => { ctx.db.$client.close(); });

function paddock(decor: string[] = []) {
  return ctx.db.insert(schema.lots).values({
    userId: user, type: 'paddock', kind: 'herbivore_paddock', name: 'Herbivore Paddock', decor,
  }).returning().get().id;
}

async function buy(lot: number, item: string) {
  const cmd = fakeCommand({ name: 'decorate', user, guild: 'g', createdTimestamp: ctx.now(), options: { lot, item } });
  await routeInteraction(ctx, testRegistry, cmd.asInteraction(), dailyRouterHooks);
  expect(cmd.replies).toHaveLength(1);
  expect(cmd.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
  return (cmd.replies[0] as { content: string }).content;
}

const account = () => ctx.db.select().from(schema.users).get()!;

it('privately shows the exact purchase and live stars, ignoring cached and best stars', async () => {
  const id = paddock();
  const before = liveRating(ctx, user);
  const receipt = await buy(id, 'palm_tree');
  const after = liveRating(ctx, user);
  expect(after).toBeGreaterThan(before);
  expect(receipt).toContain('Palm Tree');
  expect(receipt).toContain('500 cash');
  expect(receipt).toContain('Herbivore Paddock');
  expect(receipt).toContain('lot #' + id);
  expect(receipt).toContain('1/5');
  expect(receipt).toContain(formatParkRating(before) + '★ → ' + formatParkRating(after) + '★');
  expect(account()).toMatchObject({ cash: 1000, parkRating: after, ratingHighWater: 900 });
  expect(await buy(id, 'palm_tree')).toContain('No cash spent');
  expect(account().cash).toBe(1000);
  expect(await buy(id, 'grass_tuft')).toContain('400 cash');
  expect(account().cash).toBe(600);
});

it('counts distinct kinds per lot and distinguishes the fifth from a sixth without a rating change', async () => {
  const id = paddock(['fern', 'fern', 'ice_block', 'tide_pool', 'boulder']);
  const fifth = await buy(id, 'grass_tuft');
  expect(fifth).toContain('5/5');
  expect(fifth).not.toContain('already full');
  const sixth = await buy(id, 'palm_tree');
  expect(sixth).toContain('5/5');
  expect(sixth).toContain('already full');
  expect(sixth).toContain('unchanged');
  expect(await buy(paddock(), 'palm_tree')).toContain('1/5');
  expect(account().cash).toBe(100);
});

it('shows a real comfort gain even when all five decor slots already count', async () => {
  const id = paddock(['grass_tuft', 'boulder', 'ice_block', 'tide_pool', 'lava_rock']);
  ctx.db.insert(schema.dinos).values({
    userId: user, speciesId: 'triceratops', lotId: id, lastFedAt: ctx.now(), hatchedAt: ctx.now(),
  }).run();
  const before = liveRating(ctx, user);
  const receipt = await buy(id, 'fern');
  const after = liveRating(ctx, user);
  expect(after).toBeGreaterThan(before);
  expect(receipt).toContain('already full');
  expect(receipt).toContain(formatParkRating(before) + '★ → ' + formatParkRating(after) + '★');
});

it('checks ownership and does not expose another keeper’s paddock or charge either player', async () => {
  const id = paddock();
  getOrCreateUser(ctx, 'other', 'Other');
  ctx.db.update(schema.lots).set({ userId: 'other', name: 'Private paddock' }).run();
  const before = ctx.db.select().from(schema.users).all().map(u => u.cash);
  const reply = await buy(id, 'fern');
  expect(reply).toContain('do not own');
  expect(reply).not.toContain('Private paddock');
  expect(ctx.db.select().from(schema.users).all().map(u => u.cash)).toEqual(before);
  expect(ctx.db.select().from(schema.lots).get()?.decor).toEqual([]);
});

it('refuses invalid or unaffordable items privately without a charge or success receipt', async () => {
  const id = paddock();
  ctx.db.update(schema.users).set({ cash: 0 }).run();
  expect(await buy(id, 'palm_tree')).toContain('Not enough cash');
  expect(await buy(id, 'unknown')).toContain('Unknown decoration');
  expect(await buy(id + 1, 'fern')).toContain('do not own');
  expect(account().cash).toBe(0);
  expect(ctx.db.select().from(schema.lots).get()?.decor).toEqual([]);
});
