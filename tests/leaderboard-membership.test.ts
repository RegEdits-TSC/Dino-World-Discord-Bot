import { describe, expect, it } from 'vitest';
import { gatewayGuild, shareId } from './leaderboard-guild.js';
import { MessageFlags } from 'discord.js';
import { schema } from '../src/core/db/index.js';
import { routeInteraction } from '../src/core/router.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import { displayScores, topPlayers, playerRank } from '../src/modules/leaderboards/service.js';
import { fakeButton, fakeCommand, makeCtx, testRegistry } from './harness.js';

describe('server leaderboard consent', () => {
  it('requires an explicit Join per server, including for historical accounts', async () => {
    const ctx = makeCtx();
    const user = 'spectator';
    const dispatch = (i: ReturnType<typeof fakeButton>) => routeInteraction(ctx, testRegistry, i.asInteraction(), dailyRouterHooks);
    const board = async (guild: string) => {
      const i = fakeCommand({ name: 'top', guild, user, options: { metric: 'cash', scope: 'server' } });
      Object.assign(i.asInteraction(), { guild: gatewayGuild(guild, async () =>
        new Map([[user, { guild: { id: guild }, joinedTimestamp: Date.UTC(2026, 0, 1) }]])) });
      await dispatch(i);
      const payload = i.replies[0] as { components: Array<{ toJSON(): { components: Array<{ custom_id: string }> } }> };
      return payload.components.flatMap(row => row.toJSON().components.map(b => b.custom_id));
    };
    const click = async (customId: string, guild?: string, actor = user) => {
      const i = fakeButton({ customId, user: actor, guild });
      Object.assign(i.asInteraction(), { id: 'click', createdTimestamp: Date.UTC(2026, 1, 1), guild: guild ? gatewayGuild(guild, async () => new Map([
        [actor, { guild: { id: guild }, joinedTimestamp: Date.UTC(2026, 0, 1) }],
      ])) : null });
      await dispatch(i);
      return i;
    };
    const ranked = (guild: string) => displayScores(ctx, 'cash', 'server', guild, new Map([[user, Date.UTC(2026, 0, 1)]])).map(row => row.userId);
    try {
      const rejected = await click('hub:open:other', 'A');
      expect(rejected.replies[0]).toMatchObject({ content: 'Not your hub.' });
      expect(ctx.db.select().from(schema.userGuilds).all()).toEqual([]);
      const controls = await board('A');
      expect(controls).toContain('top:join:A');
      expect(controls).toContain('top:leave:A');
      const join = controls.find(id => id === 'top:join:A')!;
      const leave = controls.find(id => id === 'top:leave:A')!;
      await click(join, 'A');
      expect(ctx.db.select().from(schema.users).all()).toEqual([]);
      await dispatch(fakeCommand({ name: 'hub', user, guild: 'B' }));
      ctx.db.insert(schema.userGuilds).values({ userId: user, guildId: 'A', lastSeenAt: 1 }).run();
      expect(ranked('A')).toEqual([]);
      expect(ranked('B')).toEqual([]);
      expect(playerRank(ctx, 'cash', 'server', 'A', user)).toBeNull();
      await click(join); // DM
      await click(join, 'B'); // card belongs to A
      await click(join, 'A', 'another-spectator');
      expect(ctx.db.select().from(schema.leaderboardMembers).all()).toEqual([]);
      for (let repeat = 0; repeat < 2; repeat++) {
        expect((await click(join, 'A')).replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
      }
      expect(ranked('A')).toEqual([user]);
      expect(ranked('B')).toEqual([]);
      expect(ctx.db.select().from(schema.leaderboardMembers).all()).toEqual([
        { guildId: 'A', userId: user, discordJoinedAt: Date.UTC(2026, 0, 1), joinRequestId: null },
      ]);
      ctx.config.modules.park = true;
      expect(await board('A')).not.toContain('top:local:A:spectator');
      ctx.db.insert(schema.parkTourShares).values({ guildId: 'A', userId: user, grantId: shareId() }).run();
      const joinedBoard = await board('A');
      const visit = joinedBoard.find(id => id === 'top:local:A:spectator')!;
      expect(visit).toBeTruthy();
      await click('top:join:B', 'B');
      await click(leave, 'A', 'another-spectator');
      expect(ranked('A')).toEqual([user]);
      const withdrawn = await click(leave, 'A');
      expect(withdrawn.replies[0]).toMatchObject({
        content: 'You’ve left this server’s rankings. Your park can still appear on global leaderboards.',
        flags: MessageFlags.Ephemeral,
      });
      expect(ranked('A')).toEqual([]);
      await click(leave, 'A');
      expect(ranked('A')).toEqual([]);
      expect(ranked('B')).toEqual([user]);
      expect((await click(visit, 'A')).replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('no longer listed') });
      expect((await click('top:visit:spectator', 'A')).replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('/top') });
      expect(topPlayers(ctx, 'cash', 'global', null).map(row => row.userId)).toEqual([user]);
    } finally { ctx.db.$client.close(); }
  });
});
