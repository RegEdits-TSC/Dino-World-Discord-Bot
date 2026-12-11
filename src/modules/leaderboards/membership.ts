import type { Guild } from 'discord.js';

// Discord accepts up to 100 explicit user IDs in a Gateway member request.
// Always pass an array, including for one player, to obtain a fresh chunk.
export async function currentMemberJoins(guild: Guild, userIds: readonly string[]): Promise<Map<string, number>> {
  const joins = new Map<string, number>();
  for (let start = 0; start < userIds.length; start += 100) {
    const batch = userIds.slice(start, start + 100);
    const members = await guild.members.fetch({ user: batch, withPresences: false, time: 10_000 });
    for (const id of batch) {
      const member = members.get(id);
      if (member?.guild.id !== guild.id || member.joinedTimestamp === null || !Number.isFinite(member.joinedTimestamp)) continue;
      joins.set(id, member.joinedTimestamp);
    }
  }
  return joins;
}
