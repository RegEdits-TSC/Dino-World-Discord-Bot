import { createHash } from 'node:crypto';
import type { Ctx } from '../../core/context.js';

export const RESET_MARKER_REASON = 'admin:reset';

// A compact key for a player's current park and reset period fits alongside the quote in a Discord button.
export function parkControlKey(ctx: Ctx, userId: string): string | undefined {
  const park = ctx.db.$client.prepare<[string, string], { instance: string | null; reset: number | null }>(
    `SELECT park_instance AS instance, (SELECT MAX(id) FROM tx_log WHERE user_id = users.discord_id AND reason = ?) AS reset
       FROM users WHERE discord_id = ?`,
  ).get(RESET_MARKER_REASON, userId);
  if (!park) return;
  return createHash('sha256').update(JSON.stringify([park.instance, park.reset])).digest('base64url').slice(0, 22);
}
