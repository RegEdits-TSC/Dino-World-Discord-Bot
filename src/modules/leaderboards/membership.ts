import type { Guild } from 'discord.js';

// Discord accepts up to 100 explicit user IDs in a Gateway member request.
// Always pass an array, including for one player, to obtain a fresh chunk.
export async function currentMemberJoins(guild: Guild, userIds: readonly string[], deadline = performance.now() + 10_000): Promise<Map<string, number>> {
  const joins = new Map<string, number>();
  for (let start = 0; start < userIds.length; start += 100) {
    const batch = userIds.slice(start, start + 100);
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) throw new Error('Leaderboard membership lookup timed out');
    const members = await guild.members.fetch({ user: batch, withPresences: false, time: remaining });
    if (performance.now() >= deadline) throw new Error('Leaderboard membership lookup timed out');
    for (const id of batch) {
      const member = members.get(id);
      if (member?.guild.id !== guild.id || member.joinedTimestamp === null || !Number.isFinite(member.joinedTimestamp)) continue;
      joins.set(id, member.joinedTimestamp);
    }
  }
  return joins;
}
