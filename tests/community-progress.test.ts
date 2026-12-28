import { MessageFlags } from 'discord.js';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { schema } from '../src/core/db/index.js';
import { routeInteraction } from '../src/core/router.js';
import { SEASON_DAYS } from '../src/core/world.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { fakeButton, fakeCommand, makeCtx, testRegistry, type FakeInteraction } from './harness.js';
import { memberGuild } from './leaderboard-guild.js';

const user = 'keeper';
const guild = 'g';
const rollover = 691 * SEASON_DAYS * 86_400_000;
let ctx: ReturnType<typeof makeCtx>;
beforeEach(() => {
  ctx = makeCtx({ nowMs: rollover - 60_000 });
  Object.assign(ctx.config.modules, { park: true, daily: true, world: true, leaderboards: true, settings: true, admin: true });
  ctx.config.ownerId = user;
  getOrCreateUser(ctx, user, 'Saved name');
  ctx.db.update(schema.users).set({ ratingHighWater: 400 }).run();
});
afterEach(() => { ctx.db.$client.close(); });

const player = (id = user) => ctx.db.select().from(schema.users).where(eq(schema.users.discordId, id)).get()!;
const seasons = () => ctx.db.select().from(schema.seasonProgress).where(eq(schema.seasonProgress.userId, user)).all();
const quests = () => ctx.db.select().from(schema.dailyQuests).where(eq(schema.dailyQuests.userId, user)).all();

async function passive(i: FakeInteraction) {
  const before = { player: player(), seasons: seasons(), quests: quests() };
  const hooks = { preDispatch: vi.fn(dailyRouterHooks.preDispatch!), postDispatch: vi.fn(dailyRouterHooks.postDispatch!) };
  await routeInteraction(ctx, testRegistry, i.asInteraction(), hooks);
  expect(hooks.preDispatch).not.toHaveBeenCalled();
  expect(hooks.postDispatch).not.toHaveBeenCalled();
  expect({ player: player(), seasons: seasons(), quests: quests() }).toEqual(before);
  expect(i.replies).toHaveLength(1);
  return i.replies[0];
}

async function daily() {
  const cmd = fakeCommand({ name: 'daily', user, guild, createdTimestamp: ctx.now() });
  await routeInteraction(ctx, testRegistry, cmd.asInteraction(), dailyRouterHooks);
}

it.each(['world', 'server', 'global'])('reserves the first-season bonus after browsing %s', async screen => {
  const request = screen === 'world' ? { name: 'world' } : { name: 'top', options: { metric: 'cash', scope: screen } };
  const reply = await passive(fakeCommand({ ...request, user, guild, createdTimestamp: ctx.now() }));
  expect(reply).toHaveProperty('embeds');
  ctx.setNow(rollover + 60_000);
  await daily();
  expect(quests().length).toBeGreaterThan(0);
  expect(seasons()).toMatchObject([{ seasonIndex: 691, headStart: 16 }]);
});

function membership(action: 'join' | 'leave') {
  return fakeButton({ customId: 'top:' + action + ':' + guild, user, guild, createdTimestamp: ctx.now() });
}

it('honors server Join and Leave while keeping the existing board and bonus intact across rollover', async () => {
  await daily();
  ctx.setNow(rollover + 60_000);
  const join = membership('join');
  Object.assign(join.asInteraction(), { id: 'join-1', guild: memberGuild(guild) });
  expect(await passive(join)).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('joined') });
  expect(ctx.db.select().from(schema.leaderboardMembers).get()).toMatchObject({ userId: user, guildId: guild, discordJoinedAt: expect.any(Number) });
  expect(await passive(membership('leave'))).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('left') });
  expect(ctx.db.select().from(schema.leaderboardMembers).all()).toEqual([]);
  expect(seasons()).toMatchObject([{ seasonIndex: 690, headStart: 16 }]);
});

it('does not start a season when Discord cannot verify a Join', async () => {
  expect(await passive(membership('join'))).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('could not confirm') });
  expect(ctx.db.select().from(schema.leaderboardMembers).all()).toEqual([]);
});

it.each(['channel', 'world-news'])('changes the server setting %s without changing the operator’s park', async sub => {
  const cmd = fakeCommand({ name: 'settings', sub, user, guild, createdTimestamp: ctx.now(),
    options: sub === 'channel' ? { channel: 'notice' } : { state: 'on' } });
  const reply = await passive(cmd);
  if (sub === 'channel') expect(cmd.deferOpts).toEqual([{ flags: MessageFlags.Ephemeral }]);
  else expect(reply).toMatchObject({ flags: MessageFlags.Ephemeral });
  const saved = ctx.db.select().from(schema.guildSettings).get();
  expect(saved).toMatchObject(sub === 'channel' ? { guildId: guild, notifyChannelId: 'notice' } : { guildId: guild, worldBroadcast: true });
});

it.each(['give', 'reset', 'reminders'])('keeps /admin %s separate from the operator’s gameplay', async sub => {
  getOrCreateUser(ctx, 'target', 'Target');
  ctx.db.update(schema.users).set({ cash: 700 }).where(eq(schema.users.discordId, 'target')).run();
  const cmd = fakeCommand({ name: 'admin', sub, user, guild, createdTimestamp: ctx.now(),
    options: { user: { id: 'target' }, ...(sub === 'give' ? { cash: 10 } : sub === 'reset' ? { confirm: 'target' } : {}) } });
  const reply = await passive(cmd);
  expect(reply).toMatchObject({ flags: MessageFlags.Ephemeral });
  expect(player('target').cash).toBe(sub === 'give' ? 710 : sub === 'reset' ? 500 : 700);
  if (sub === 'reminders') expect(reply).toMatchObject({ content: expect.stringContaining('Activity reminders') });
});

it.each(['give', 'reset'])('still applies a deliberate self-targeted %s without opening a season', async sub => {
  ctx.db.update(schema.users).set({ cash: 700 }).run();
  const cmd = fakeCommand({ name: 'admin', sub, user, guild, createdTimestamp: ctx.now(),
    options: { user: { id: user }, ...(sub === 'give' ? { cash: 10 } : { confirm: user }) } });
  await routeInteraction(ctx, testRegistry, cmd.asInteraction(), dailyRouterHooks);
  expect(player()).toMatchObject({ cash: sub === 'give' ? 710 : 500, displayName: 'Saved name' });
  expect(seasons()).toEqual([]);
  expect(quests()).toEqual([]);
});

it('refuses a non-owner before updating either park', async () => {
  ctx.config.ownerId = 'owner';
  const target = getOrCreateUser(ctx, 'target', 'Target');
  const cmd = fakeCommand({ name: 'admin', sub: 'give', user, guild, options: { user: { id: 'target' }, cash: 10 } });
  expect(await passive(cmd)).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('Owner only') });
  expect(player('target')).toEqual(target);
});
