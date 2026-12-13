import { describe, expect, it, vi } from 'vitest';
import { gatewayGuild } from './leaderboard-guild.js';
import { MessageFlags } from 'discord.js';
import { eq } from 'drizzle-orm';
import { schema } from '../src/core/db/index.js';
import { routeInteraction } from '../src/core/router.js';
import { fakeButton, fakeCommand, makeCtx, testRegistry } from './harness.js';
import { currentMemberJoins } from '../src/modules/leaderboards/membership.js';

describe('fresh server leaderboard membership', () => {
  it('requests only enrolled IDs in batches and omits missing, unknown and foreign memberships', async () => {
    const ids = Array.from({ length: 201 }, (_, n) => String(n + 1));
    const fetch = vi.fn(async ({ user }: { user: string[] }) => {
      const records = new Map<string, { guild: { id: string }; joinedTimestamp: number | null }>();
      for (const id of user) {
        if (id === '12') continue;
        records.set(id, { guild: { id: id === '8' ? 'elsewhere' : 'home' }, joinedTimestamp: id === '9' ? null : 100 });
      }
      return records;
    });
    const guild = gatewayGuild('home', fetch);
    expect(await currentMemberJoins(guild, [])).toEqual(new Map());
    expect(fetch).not.toHaveBeenCalled();
    const joins = await currentMemberJoins(guild, ids);
    expect(joins.size).toBe(198);
    expect(joins.has('12')).toBe(false);
    expect(joins.has('8')).toBe(false);
    expect(joins.has('9')).toBe(false);
    expect(joins.get('201')).toBe(100);
    expect(fetch.mock.calls.map(([request]) => request.user.length)).toEqual([100, 100, 1]);
    expect(fetch.mock.calls.flatMap(([request]) => request.user)).toEqual(ids);
    expect(fetch.mock.calls[2][0]).toMatchObject({ user: ['201'], withPresences: false });
  });

  it('does not return a partial roster when a later lookup times out', async () => {
    const guild = gatewayGuild('g', vi.fn().mockResolvedValueOnce(new Map())
      .mockRejectedValueOnce(new Error('synthetic timeout')));
    await expect(currentMemberJoins(guild, Array.from({ length: 101 }, (_, i) => String(i)))).rejects.toThrow('synthetic timeout');
  });
});


describe('Visit from an existing local leaderboard message', () => {
  it.each(['left', 'rejoined', 'unavailable', 'withdrawn during lookup', 'left during rendering', 'unknown date', 'replaced showcase grant', 'curation changed', 'stayed'])('rechecks the local Visit when the member has %s', async reason => {
    const ctx = makeCtx();
    try {
      ctx.config.modules.park = true;
      ctx.db.insert(schema.users).values({ discordId: 'park-owner', lastCollectAt: 0, createdAt: 0 }).run();
      ctx.db.insert(schema.leaderboardMembers).values({ guildId: 'home', userId: 'park-owner', discordJoinedAt: 100 }).run();
      ctx.db.insert(schema.parkTourShares).values({ guildId: 'home', userId: 'park-owner', grantId: 'explicit' }).run();
      if (reason === 'curation changed') {
        const d = ctx.db.insert(schema.dinos).values({userId: 'park-owner', speciesId: 'triceratops', nickname: 'Old feature',
          hunger: 100, lastFedAt: 0, hatchedAt: 0}).returning().get();
        ctx.db.update(schema.users).set({ motto: 'Old motto', featuredDinoId: d.id }).run();
      }
      const visit = fakeButton({ customId: 'top:local:home:park-owner', user: 'visitor', guild: 'home' });
      let lookups = 0;
      const fetch = vi.fn(async () => {
        lookups++;
        if (reason === 'curation changed' && lookups === 2) {
          ctx.db.update(schema.users).set({ motto: '', featuredDinoId: null }).run();
        }
        if (reason === 'unavailable') throw new Error('synthetic outage');
        if (reason === 'replaced showcase grant' && lookups === 2) {
          ctx.db.update(schema.parkTourShares).set({ grantId: 'new permission' }).run();
        }
        if (reason === 'withdrawn during lookup') ctx.db.delete(schema.leaderboardMembers).run();
        return reason === 'left' || (reason === 'left during rendering' && lookups === 2) ? new Map() : new Map([['park-owner', {
          guild: { id: 'home' }, joinedTimestamp: reason === 'unknown date' ? null : reason === 'rejoined' ? 200 : 100,
        }]]);
      });
      Object.assign(visit.asInteraction(), { guild: gatewayGuild('home', fetch) });
      await routeInteraction(ctx, testRegistry, visit.asInteraction());
      expect(fetch).toHaveBeenCalledTimes(['left during rendering', 'stayed', 'replaced showcase grant', 'curation changed'].includes(reason) ? 2 : 1);
      expect(visit.replyKinds).toEqual(['followUp']);
      if (reason === 'stayed' || reason === 'curation changed') {
        expect(JSON.stringify(visit.replies)).not.toMatch(/Old motto|Old feature|triceratops.webp/);
        expect(visit.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, embeds: expect.any(Array) });
        return;
      }
      expect(visit.replies).toEqual([{
        flags: MessageFlags.Ephemeral,
        content: expect.stringContaining(reason === 'replaced showcase grant' ? 'no shared showcase' : reason === 'unavailable' || reason === 'unknown date' ? 'Try Visit again' : 'no longer listed'),
      }]);
    } finally { ctx.db.$client.close(); }
  });
});

describe('server ranking after leaving Discord', () => {
  it('hides a departed park, requires a new Join after reentry and preserves its score', async () => {
    const ctx = makeCtx();
    const guildId = 'server';
    const owner = 'owner';
    let epoch: number | undefined = 100;
    const fetch = vi.fn(async () => epoch === undefined ? new Map() :
      new Map([[owner, { guild: { id: guildId }, joinedTimestamp: epoch }]]));
    const guild = gatewayGuild(guildId, fetch);
    const board = async (scope: string) => {
      const i = fakeCommand({ name: 'top', user: owner, guild: guildId, options: { scope, metric: 'cash' } });
      Object.assign(i.asInteraction(), { guild });
      await routeInteraction(ctx, testRegistry, i.asInteraction());
      const payload = i.replies[0] as { embeds: Array<{ data: { description: string } }> };
      return payload.embeds[0].data.description;
    };
    const join = async () => {
      const i = fakeButton({ customId: 'top:join:server', user: owner, guild: guildId });
      Object.assign(i.asInteraction(), { guild, id: 'join-request', createdTimestamp: 300, member: { joinedTimestamp: 1 } });
      await routeInteraction(ctx, testRegistry, i.asInteraction());
      expect(i.replies[0]).toMatchObject({ content: expect.stringContaining('has joined') });
    };
    try {
      ctx.db.insert(schema.users).values({ discordId: owner, cash: 1234, lastCollectAt: 0, createdAt: 0 }).run();
      // Rows written by #78 carry no Discord join timestamp in either guild.
      ctx.db.insert(schema.leaderboardMembers).values([
        { guildId, userId: owner }, { guildId: 'second', userId: owner },
      ]).run();
      expect(await board('server')).not.toContain('owner');
      expect(fetch).not.toHaveBeenCalled();
      expect(await board('global')).toContain('owner — 1,234');
      await join();
      expect(ctx.db.select().from(schema.leaderboardMembers).all()).toEqual(expect.arrayContaining([
        { guildId, userId: owner, discordJoinedAt: 100, joinRequestId: null },
        { guildId: 'second', userId: owner, discordJoinedAt: null, joinRequestId: null },
      ]));
      expect(await board('server')).toContain('owner — 1,234');
      epoch = undefined;
      expect(await board('server')).not.toContain('owner');
      epoch = 200;
      expect(await board('server')).not.toContain('owner');
      expect(await board('global')).toContain('owner — 1,234');
      await join();
      expect(await board('server')).toContain('owner — 1,234');
      fetch.mockRejectedValueOnce(new Error('synthetic timeout'));
      expect(await board('server')).toContain('could not verify');
      expect(await board('server')).toContain('owner — 1,234');
    } finally { ctx.db.$client.close(); }
  });
});

it.each([true, false])('rechecks visible players and avoids stale exact footer ranks on large boards (departure %s)', async leave => {
  const ctx = makeCtx();
  try {
    const ids = Array.from({ length: 101 }, (_, i) => String(i + 1));
    ctx.db.insert(schema.users).values(ids.map((discordId, i) => ({ discordId, cash: 200 - i, createdAt: 0, lastCollectAt: 0 }))).run();
    ctx.db.insert(schema.leaderboardMembers).values(ids.map(userId => ({ guildId: 'g', userId, discordJoinedAt: 100 }))).run();
    let departed = false;
    const fetch = vi.fn(async ({ user }: { user: string[] }) => {
      const result = new Map(user.filter(id => !departed || id !== '1').map(id => [id, { guild: { id: 'g' }, joinedTimestamp: 100 }]));
      if (user.length === 1) departed = leave;
      return result;
    });
    const board = fakeCommand({ name: 'top', user: '101', guild: 'g', options: { metric: 'cash' } });
    Object.assign(board.asInteraction(), { guild: gatewayGuild('g', fetch) });
    await routeInteraction(ctx, testRegistry, board.asInteraction());
    expect(fetch.mock.calls.map(([request]) => request.user.length)).toEqual([100, 1, 11]);
    const message = board.replies[0] as { embeds: Array<{ data: { description: string; footer?: unknown } }> };
    if (leave) {
      expect(message.embeds[0].data.description).toContain('could not verify');
      expect(message.embeds[0].data.footer).toBeUndefined();
    } else {
      expect(message.embeds[0].data.description).toContain('**1.** 1');
      expect(message.embeds[0].data.footer).toMatchObject({ text: 'Your score: 100 · outside the top 10' });
    }
  } finally { ctx.db.$client.close(); }
});

it('limits elapsed time for the whole lookup and withholds partial results', async () => {
  const now = vi.spyOn(performance, 'now').mockReturnValueOnce(0).mockReturnValueOnce(0).mockReturnValueOnce(10_001);
  try {
    const fetch = vi.fn().mockResolvedValue(new Map());
    const guild = gatewayGuild('g', fetch);
    await expect(currentMemberJoins(guild, Array.from({ length: 101 }, (_, i) => String(i)))).rejects.toThrow('timed out');
    expect(fetch).toHaveBeenCalledOnce();
  } finally { now.mockRestore(); }
});


it('retires only definitively stale opt-ins and preserves a fresh Join during lookup', async () => {
  const ctx = makeCtx();
  try {
    const ids = ['departed', 'rejoined', 'renewed', 'unknown'];
    ctx.db.insert(schema.users).values(ids.map(discordId => ({ discordId, createdAt: 0, lastCollectAt: 0 }))).run();
    ctx.db.insert(schema.leaderboardMembers).values(ids.map(userId => ({ guildId: 'g', userId, discordJoinedAt: 100 }))).run();
    const lookup = async () => {
      ctx.db.update(schema.leaderboardMembers).set({ discordJoinedAt: 200 })
        .where(eq(schema.leaderboardMembers.userId, 'renewed')).run();
      return new Map(['rejoined', 'renewed', 'unknown'].map(id => [id, {
        guild: { id: 'g' }, joinedTimestamp: id === 'unknown' ? null : 200,
      }]));
    };
    const board = fakeCommand({ name: 'top', user: 'visitor', guild: 'g', options: { metric: 'cash' } });
    Object.assign(board.asInteraction(), { guild: gatewayGuild('g', lookup) });
    await routeInteraction(ctx, testRegistry, board.asInteraction());
    const message = board.replies[0] as { embeds: Array<{ data: { description: string } }> };
    expect(message.embeds[0].data.description).toContain('could not verify');
    const rows = ctx.db.select().from(schema.leaderboardMembers).all();
    expect(rows).toHaveLength(4);
    expect(rows).toEqual(expect.arrayContaining([
      { guildId: 'g', userId: 'departed', discordJoinedAt: null, joinRequestId: null },
      { guildId: 'g', userId: 'rejoined', discordJoinedAt: null, joinRequestId: null },
      { guildId: 'g', userId: 'renewed', discordJoinedAt: 200, joinRequestId: null },
      { guildId: 'g', userId: 'unknown', discordJoinedAt: 100, joinRequestId: null },
    ]));
  } finally { ctx.db.$client.close(); }
});


it.each(['missing', 'leave'])('does not confirm a Join from a cached timestamp when the fresh lookup yields %s', async reason => {
  const ctx = makeCtx();
  try {
    ctx.db.insert(schema.users).values({ discordId: 'user', createdAt: 0, lastCollectAt: 0 }).run();
    const guild = gatewayGuild('g', async () => {
      if (reason === 'leave') {
        const leave = fakeButton({ customId: 'top:leave:g', user: 'user', guild: 'g' });
        await routeInteraction(ctx, testRegistry, leave.asInteraction());
      }
      return new Map([['user', { guild: { id: 'g' }, joinedTimestamp: reason === 'leave' ? 200 : null }]]);
    });
    const i = fakeButton({ customId: 'top:join:g', user: 'user', guild: 'g' });
    Object.assign(i.asInteraction(), { guild, id: 'join-request', createdTimestamp: 300, member: { joinedTimestamp: 100 } });
    await routeInteraction(ctx, testRegistry, i.asInteraction());
    expect(i.replies[0]).toMatchObject({ content: expect.stringContaining(reason === 'leave' ? 'listing changed' : 'try Join again') });
    const rows = ctx.db.select().from(schema.leaderboardMembers).all();
    expect(rows).toEqual(reason === 'leave' ? [] : [{ guildId: 'g', userId: 'user', discordJoinedAt: null, joinRequestId: null }]);
  } finally { ctx.db.$client.close(); }
});


it('binds each Join to its own click, including across departure, Leave and concurrent board cleanup', async () => {
  const ctx = makeCtx();
  const viewed = () => ctx.db.select().from(schema.leaderboardMembers).get()?.discordJoinedAt;
  const guild = (at: number) => gatewayGuild('g', async () => new Map([['u', { guild: { id: 'g' }, joinedTimestamp: at }]]));
  const click = (request: string, time: number, current: ReturnType<typeof gatewayGuild>) => {
    const i = fakeButton({ customId: 'top:join:g', user: 'u', guild: 'g' });
    Object.assign(i.asInteraction(), { id: request, createdTimestamp: time, guild: current });
    return routeInteraction(ctx, testRegistry, i.asInteraction());
  };
  const delayed = (at: number) => {
    let start!: () => void, release!: () => void;
    const started = new Promise<void>(done => { start = done; });
    const pending = new Promise<void>(done => { release = done; });
    const current = gatewayGuild('g', async () => {
      start(); await pending;
      return new Map([['u', { guild: { id: 'g' }, joinedTimestamp: at }]]);
    });
    return { started, release, current };
  };
  try {
    ctx.db.insert(schema.users).values({ discordId: 'u', createdAt: 0, lastCollectAt: 0 }).run();
    await click('before-return', 150, guild(200));
    expect(viewed()).toBeNull();
    await click('ambiguous-millisecond', 200, guild(200));
    expect(viewed()).toBeNull();
    await click('after-return', 201, guild(200));
    expect(viewed()).toBe(200);
    await routeInteraction(ctx, testRegistry, fakeButton({ customId: 'top:leave:g', user: 'u', guild: 'g' }).asInteraction());
    const first = delayed(100), second = delayed(200);
    const older = click('older', 150, first.current);
    await first.started;
    await routeInteraction(ctx, testRegistry, fakeButton({ customId: 'top:leave:g', user: 'u', guild: 'g' }).asInteraction());
    const newer = click('newer', 300, second.current);
    await second.started;
    first.release(); await older;
    expect(viewed()).toBeNull();
    second.release(); await newer;
    expect(viewed()).toBe(200);
    const third = delayed(400);
    const renewing = click('third', 450, third.current);
    await third.started;
    const board = fakeCommand({ name: 'top', user: 'visitor', guild: 'g', options: { metric: 'cash' } });
    Object.assign(board.asInteraction(), { guild: guild(400) });
    await routeInteraction(ctx, testRegistry, board.asInteraction());
    expect(viewed()).toBeNull();
    third.release(); await renewing;
    expect(viewed()).toBe(400);
  } finally { ctx.db.$client.close(); }
});
