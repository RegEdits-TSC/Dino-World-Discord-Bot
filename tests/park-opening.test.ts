import { MessageFlags } from 'discord.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { schema } from '../src/core/db/index.js';
import { routeInteraction } from '../src/core/router.js';
import { beginDeletion, resolveDeletion } from '../src/modules/account/service.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import { getOrCreateUser, openParkFromHub } from '../src/modules/park/service.js';
import { fakeButton, fakeCommand, makeCtx, replyText, testRegistry } from './harness.js';

let ctx: ReturnType<typeof makeCtx>;
const before = 1_000_000;
const applied = before + 10;
const user = 'keeper';

function remove() {
  const token = beginDeletion(ctx, user)!;
  ctx.setNow(applied);
  expect(resolveDeletion(ctx, user, token, true, before + 1)).toBe('deleted');
  ctx.setNow(applied + 10);
}

beforeEach(() => {
  ctx = makeCtx({ nowMs: before });
  ctx.config.modules.daily = true;
  ctx.config.modules.park = true;
  ctx.config.modules.hub = true;
  getOrCreateUser(ctx, user, 'Old park');
});
afterEach(() => ctx.db.$client.close());

function expectEmpty() {
  expect(ctx.db.select().from(schema.users).all()).toHaveLength(0);
  expect(ctx.db.select().from(schema.foodInventory).all()).toHaveLength(0);
  expect(ctx.db.select().from(schema.dailyQuests).all()).toHaveLength(0);
  expect(ctx.db.select().from(schema.seasonProgress).all()).toHaveLength(0);
  expect(ctx.db.select().from(schema.txLog).all()).toHaveLength(0);
}

const openings = ['park view', 'daily', 'season', 'achievements', 'eggs', 'dex list', 'dino list',
  'battle chapters', 'guests view', 'trade list', 'hub', 'park landmark'];

it.each(openings)('only a fresh /%s can start a park after deletion', async route => {
  remove();
  const [name, sub] = route.split(' ');
  const send = async (createdTimestamp: number) => {
    const cmd = fakeCommand({ name, sub, user, createdTimestamp });
    await routeInteraction(ctx, testRegistry, cmd.asInteraction(), dailyRouterHooks);
    return cmd.replies[0];
  };
  for (const issued of [before, before + 2, applied]) {
    const reply = await send(issued);
    expectEmpty();
    expect(reply).toMatchObject({ flags: MessageFlags.Ephemeral });
    expect(replyText(reply)).toMatch(/expired|again/i);
  }
  await send(applied + 1);
  expect(ctx.db.select().from(schema.users).get()?.cash).toBe(500);
  expect(ctx.db.select().from(schema.foodInventory).all()).toHaveLength(2);
  expect(ctx.db.select().from(schema.seasonProgress).all()).toHaveLength(1);
});

it.each(['daily_quests', 'season_progress'])('rolls back a first Hub opening when %s fails and permits retry', async table => {
  remove();
  const open = async () => {
    const cmd = fakeCommand({ name: 'hub', user, createdTimestamp: ctx.now() });
    await routeInteraction(ctx, testRegistry, cmd.asInteraction(), dailyRouterHooks);
    return cmd.replies[0];
  };
  ctx.db.$client.exec(`CREATE TRIGGER fail_setup BEFORE INSERT ON ${table}
    BEGIN SELECT RAISE(ABORT, 'synthetic setup failure'); END;`);
  expect(await open()).toMatchObject({ flags: MessageFlags.Ephemeral });
  expectEmpty();
  ctx.db.$client.exec('DROP TRIGGER fail_setup');
  ctx.setNow(ctx.now() + 1);
  expect(await open()).toMatchObject({ flags: MessageFlags.Ephemeral, embeds: [expect.anything()] });
  const parks = ctx.db.select().from(schema.users).all();
  expect(parks).toMatchObject([{ discordId: user, cash: 500, hubOpenedAt: ctx.now() }]);
  expect(parks[0].foodOrdersAfter).toBeGreaterThanOrEqual(ctx.now());
  expect(ctx.db.select().from(schema.foodInventory).all()).toHaveLength(2);
  expect(ctx.db.select().from(schema.dailyQuests).all()).toHaveLength(1);
  expect(ctx.db.select().from(schema.seasonProgress).all()).toHaveLength(1);
});

it('keeps a deleted park closed when browsing Shop offers, even on a fresh request', async () => {
  remove();
  ctx.config.modules.shop = true;
  for (const createdTimestamp of [before, before + 2, applied, applied + 1]) {
    const cmd = fakeCommand({ name: 'shop', sub: 'view', user, createdTimestamp });
    await routeInteraction(ctx, testRegistry, cmd.asInteraction(), dailyRouterHooks);
    expect(cmd.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, embeds: [expect.anything()] });
    expectEmpty();
  }
});

it('keeps the anonymous cutoff through restart and does not require the Hub', async () => {
  remove();
  ctx = makeCtx({ db: ctx.db, nowMs: applied + 50 });
  ctx.config.modules.hub = false;
  for (const issued of [before, applied, applied + 1]) {
    const cmd = fakeCommand({ name: 'eggs', user: 'newcomer', createdTimestamp: issued });
    await routeInteraction(ctx, testRegistry, cmd.asInteraction());
    if (issued <= applied) expectEmpty();
  }
  expect(ctx.db.select().from(schema.users).get()).toMatchObject({ discordId: 'newcomer', cash: 500 });
});

it('allows a different established park to continue during another keeper’s deletion', async () => {
  const original = getOrCreateUser(ctx, 'other', 'Other');
  remove();
  const cmd = fakeCommand({ name: 'eggs', user: 'other', createdTimestamp: before });
  await routeInteraction(ctx, testRegistry, cmd.asInteraction(), dailyRouterHooks);
  expect(replyText(cmd.replies[0])).not.toMatch(/expired/);
  expect(ctx.db.select().from(schema.users).get()?.parkInstance).toBe(original.parkInstance);
  expect(ctx.db.select().from(schema.seasonProgress).get()?.userId).toBe('other');
});

it('rejects delayed Hub buttons through deletion and accepts a fresh /hub immediately afterward', async () => {
  remove();
  expect(openParkFromHub(ctx, user, 'Old', applied)).toBe(false);
  for (const createdTimestamp of [before + 2, applied]) {
    const btn = fakeButton({ customId: 'hub:open:keeper', user, createdTimestamp, ephemeral: true });
    await routeInteraction(ctx, testRegistry, btn.asInteraction(), dailyRouterHooks);
    expect(replyText(btn.replies[0])).toMatch(/expired/);
    expectEmpty();
  }
  // Only a fresh command is evidence of intent to create a replacement park.
  const fresh = fakeCommand({ name: 'hub', user, createdTimestamp: applied + 1 });
  await routeInteraction(ctx, testRegistry, fresh.asInteraction(), dailyRouterHooks);
  expect(fresh.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, embeds: expect.any(Array) });
  expect(ctx.db.select().from(schema.users).get()).toMatchObject({
    hubOpenedAt: applied + 1, foodOrdersAfter: applied + 1,
  });
});

it('rechecks the cutoff when deletion happens after dispatch begins', async () => {
  const cmd = fakeCommand({ name: 'eggs', user, createdTimestamp: before });
  await routeInteraction(ctx, testRegistry, cmd.asInteraction(), { preDispatch: () => { remove(); } });
  expectEmpty();
  expect(cmd.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
});

it('retains the application cutoff if removal has to initialize the clock row', async () => {
  const saved = applied + 5;
  ctx.db.update(schema.users).set({ digClaimThrough: saved }).run();
  ctx.db.delete(schema.foodOrderClock).run();
  remove();
  const command = fakeCommand({ name: 'eggs', user, createdTimestamp: saved });
  await routeInteraction(ctx, testRegistry, command.asInteraction(), dailyRouterHooks);
  expectEmpty();
  expect(ctx.db.select().from(schema.foodOrderClock).get()).toMatchObject({
    lastLifecycleAt: before + 1, expiredEggAt: saved,
  });
  expect(openParkFromHub(ctx, user, 'New park', saved + 1)).toBe(true);
});

it('honors the pre-upgrade removal time on a clock row rebuilt by the old writer', async () => {
  remove();
  // Old recordParkRemoval inserted latest_egg_at_ms alone when the clock
  // was missing. Deletion also stamped the retired fight time.
  ctx.db.delete(schema.foodOrderClock).run();
  ctx.db.insert(schema.foodOrderClock).values({
    id: 1, latestAt: 0, lastLifecycleAt: before + 1, latestEggAt: applied, retiredFightAt: applied,
  }).run();
  ctx = makeCtx({ db: ctx.db, nowMs: applied + 10 });
  const send = async (createdTimestamp: number) => {
    const cmd = fakeCommand({ name: 'eggs', user, createdTimestamp });
    await routeInteraction(ctx, testRegistry, cmd.asInteraction(), dailyRouterHooks);
    return cmd.replies[0];
  };
  const tied = await send(applied);
  expectEmpty();
  expect(tied).toMatchObject({ flags: MessageFlags.Ephemeral });
  expect(replyText(tied)).toContain('expired');
  await send(applied + 1);
  expect(ctx.db.select().from(schema.users).get()?.cash).toBe(500);
});

it('does not use a newer unpaid preview as the cutoff on an ordinary installation', async () => {
  ctx.db.update(schema.foodOrderClock).set({ lastLifecycleAt: before, latestEggAt: applied }).run();
  const cmd = fakeCommand({ name: 'eggs', user: 'newcomer', createdTimestamp: before + 1 });
  await routeInteraction(ctx, testRegistry, cmd.asInteraction());
  expect(ctx.db.select().from(schema.users).all().map(row => row.discordId)).toContain('newcomer');
});

it('does not use a delayed Collect click to open a park or start progress', async () => {
  remove();
  const old = fakeButton({ customId: 'park:collect', user, ephemeral: true, createdTimestamp: before });
  await routeInteraction(ctx, testRegistry, old.asInteraction(), dailyRouterHooks);
  expectEmpty();
  expect(old.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
  expect(replyText(old.replies[0])).toContain('expired');
});

it('cannot create a park on an unverifiable interaction timestamp', async () => {
  remove();
  const cmd = fakeCommand({ name: 'eggs', user, createdTimestamp: Number.NaN });
  await routeInteraction(ctx, testRegistry, cmd.asInteraction());
  expectEmpty();
  expect(cmd.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
});
