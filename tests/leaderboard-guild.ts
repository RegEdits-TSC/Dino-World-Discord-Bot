import { EventEmitter } from 'node:events';
import type { Guild } from 'discord.js';

type Member = { guild: { id: string }; joinedTimestamp: number | null };
type Request = { user: string[]; nonce: string };

export function gatewayGuild(id: string, lookup: (request: Request) => Promise<Map<string, Member>>): Guild {
  const ws = new EventEmitter();
  return { id, client: { ws }, members: { fetch: async (request: Request) => {
    const members = await lookup(request);
    const records = [...members].filter(([, member]) => member.guild.id === id).map(([userId, member]) => ({
      user: { id: userId }, joined_at: member.joinedTimestamp == null ? undefined : new Date(member.joinedTimestamp).toISOString(),
    }));
    ws.emit('GUILD_MEMBERS_CHUNK', { guild_id: id, nonce: request.nonce, members: records, not_found: request.user.filter(key => !members.has(key)) });
    return members;
  } } } as unknown as Guild;
}
