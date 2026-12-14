import { createHash } from 'node:crypto';
import { ComponentType, MessageFlags, type MessageComponentInteraction } from 'discord.js';
import type { Ctx } from '../../core/context.js';

// Old public dashboards and their Lots confirmations can survive a deployment.
export function retiredDashboardControl(i: MessageComponentInteraction): boolean {
  if (i.message?.flags?.has(MessageFlags.Ephemeral)) return false;
  if (/^hub:(feedall|refresh)(:|$)/.test(i.customId)) return true;
  // The same Hub shortcut is also on care alerts. Only the dashboard pairs it with Collect.
  if (i.customId.startsWith('hub:open:')) {
    return i.message.components.some(row => row.type === ComponentType.ActionRow
      && row.components.some(button => 'customId' in button && button.customId === 'park:collect'));
  }
  return /^park:(dinos|tab|feedall|collect|build|upgrade|construct|upgyes|buildno|upgno|goto:(roster|landmark|guests))(:|$)/.test(i.customId);
}

// A single anonymous reset/deletion time invalidates older in-flight Hub openings.
export function recordParkRemoval(ctx: Ctx, issuedAt: number): void {
  if (!Number.isSafeInteger(issuedAt)) throw new Error('Missing lifecycle interaction timestamp');
  ctx.db.$client.prepare(`INSERT INTO food_order_clock (id, latest_at_ms, last_lifecycle_at_ms) VALUES (1, 0, ?)
    ON CONFLICT(id) DO UPDATE SET last_lifecycle_at_ms = excluded.last_lifecycle_at_ms
    WHERE last_lifecycle_at_ms IS NULL OR last_lifecycle_at_ms < excluded.last_lifecycle_at_ms`).run(issuedAt);
}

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
