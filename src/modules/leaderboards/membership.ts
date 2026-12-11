import { SnowflakeUtil, type Guild } from 'discord.js';
import { GatewayDispatchEvents, type GatewayGuildMembersChunkDispatchData } from 'discord-api-types/v10';

// A cached GuildMember retains its old joinedTimestamp if a new packet omits
// joined_at. Read the matching wire chunk before discord.js merges that cache.
export async function currentMemberJoins(
  guild: Guild, userIds: readonly string[], deadline = performance.now() + 10_000, absent = new Set<string>(),
): Promise<Map<string, number>> {
  const joins = new Map<string, number>();
  for (let start = 0; start < userIds.length; start += 100) {
    const batch = userIds.slice(start, start + 100);
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) throw new Error('Leaderboard membership lookup timed out');
    const nonce = SnowflakeUtil.generate().toString();
    const record = (chunk: GatewayGuildMembersChunkDispatchData) => {
      if (chunk.guild_id !== guild.id || chunk.nonce !== nonce) return;
      for (const member of chunk.members) {
        const id = member.user?.id;
        const joined = Date.parse(member.joined_at ?? '');
        if (id && batch.includes(id) && Number.isFinite(joined)) joins.set(id, joined);
      }
      for (const id of chunk.not_found ?? []) if (typeof id === 'string' && batch.includes(id)) absent.add(id);
    };
    guild.client.ws.on(GatewayDispatchEvents.GuildMembersChunk, record);
    try {
      await guild.members.fetch({ user: batch, withPresences: false, time: remaining, nonce });
    } finally {
      guild.client.ws.off(GatewayDispatchEvents.GuildMembersChunk, record);
    }
    if (performance.now() >= deadline) throw new Error('Leaderboard membership lookup timed out');
  }
  return joins;
}
