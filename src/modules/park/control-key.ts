import { createHash, createHmac, hkdfSync } from 'node:crypto';
import { ComponentType, MessageFlags, type MessageComponentInteraction } from 'discord.js';
import { FEED_BATCH_REASON } from '../../core/economy.js';
import { schema } from '../../core/db/index.js';
import { eq } from 'drizzle-orm';
import type { Ctx } from '../../core/context.js';

export function dashboardCollectId(owner: string, park: string): string {
  return `park:collect:${owner}:${park}`;
}

// Old public dashboards and their Lots confirmations can survive a deployment.
export function retiredDashboardControl(i: MessageComponentInteraction): boolean {
  if (i.message?.flags?.has(MessageFlags.Ephemeral)) return false;
  if (/^hub:(feedall|refresh)(:|$)/.test(i.customId)) return true;
  // The same Hub shortcut is also on care alerts. Only the dashboard pairs it with Collect.
  if (i.customId.startsWith('hub:open:')) {
    return i.message.components.some(row => row.type === ComponentType.ActionRow
      && row.components.some(button => 'customId' in button && /^park:collect(:|$)/.test(button.customId ?? '')));
  }
  return /^park:(dinos|tab|feedall|collect|build|upgrade|construct|landmark|upgyes|buildno|upgno|goto:(roster|landmark|guests))(:|$)/.test(i.customId);
}

export class ExpiredParkOpening extends Error {}

// lastLifecycleAt records the Discord request. The shared order cutoff
// also covers requests issued while a removal waited for the SQLite writer.
export function canOpenMissingPark(
  clock: typeof schema.foodOrderClock.$inferSelect | undefined, issuedAt: number,
): boolean {
  if (!clock || !Number.isSafeInteger(issuedAt)) return false;
  // A row rebuilt by the old removal writer lacked both release stamps
  // and stored the removal boundary only in latestEggAt. On initialized
  // installations that field also includes unpaid previews.
  const legacy = clock.lastLifecycleAt != null && clock.eggReleaseAt == null && clock.digReleaseAt == null;
  const removed = clock.expiredEggAt ?? (legacy ? clock.latestEggAt : null);
  return issuedAt > Math.max(clock.lastLifecycleAt ?? -1, removed ?? -1);
}

// A single anonymous reset/deletion time invalidates older in-flight Hub openings.
export function recordParkRemoval(ctx: Ctx, issuedAt: number, owner: string): number {
  if (!Number.isSafeInteger(issuedAt)) throw new Error('Missing lifecycle interaction timestamp');
  // Discord may have issued additional orders while the removal waited for
  // the writer. Include the application time, without changing the Hub clock.
  const applied = Math.max(issuedAt, ctx.now());
  ctx.db.$client.prepare(`INSERT INTO food_order_clock (id, latest_at_ms, last_lifecycle_at_ms, expired_egg_at_ms, latest_egg_at_ms)
    SELECT 1, 0, ?, cutoff, cutoff FROM (
      SELECT max(?, coalesce((SELECT max(coalesce(egg_orders_after_ms, 0),
        coalesce(egg_retired_through_ms, 0), coalesce(dig_claim_through_ms, 0))
        FROM users WHERE discord_id = ?), 0)) AS cutoff
    ) WHERE true
    ON CONFLICT(id) DO UPDATE SET expired_egg_at_ms = max(coalesce(expired_egg_at_ms, 0), coalesce(latest_egg_at_ms, 0), excluded.latest_egg_at_ms),
    latest_egg_at_ms = max(coalesce(latest_egg_at_ms, 0), excluded.latest_egg_at_ms),
    last_lifecycle_at_ms = max(coalesce(last_lifecycle_at_ms, excluded.last_lifecycle_at_ms), excluded.last_lifecycle_at_ms)`).run(issuedAt, applied, owner);
  return applied;
}

export const RESET_MARKER_REASON = 'admin:reset';

// The creation/reset timestamp is sampled before commit. The first ledger
// entry from a known writer sampling time under a subsequent lock proves the
// park was already usable. Do not depend on arbitrary ledger timestamps.
// With no such evidence, preview the purchase and require confirmation.
export function parkRequestState(ctx: Ctx, owner: string, issuedAt: number, allowHub = false) {
  if (!Number.isSafeInteger(issuedAt)) return 'expired';
  const account = ctx.db.select({ created: schema.users.createdAt, opened: schema.users.hubOpenedAt, verified: schema.users.hubVerifiedAt })
    .from(schema.users).where(eq(schema.users.discordId, owner)).get();
  if (!account || account.created >= issuedAt || (account.opened !== null && account.opened >= issuedAt)) return 'expired';
  const reset = ctx.db.$client.prepare<[string, string], { id: number; stamp: number }>(`
    SELECT id, created_at_ms AS stamp FROM tx_log WHERE user_id = ? AND reason = ? ORDER BY id DESC LIMIT 1
  `).get(owner, RESET_MARKER_REASON);
  if (reset && reset.stamp >= issuedAt) return 'expired';
  if (allowHub && account.opened !== null && account.verified !== null && account.verified < issuedAt) return 'current';
  // A private first dig or egg purchase creates the park and debits it
  // under the same lock and timestamp. A tied receipt cannot prove that
  // the park was committed before another command was issued.
  const first = ctx.db.$client.prepare<[string, number, string, number], { stamp: number }>(`
    SELECT created_at_ms AS stamp FROM tx_log WHERE user_id = ? AND id > ?
      AND (reason = ? OR reason GLOB 'build:*' OR reason GLOB 'shop-egg:*' OR reason GLOB 'expedition:*')
      AND (created_at_ms <> ? OR purchase_message_id IS NULL
        OR (purchase_message_id NOT GLOB 'dig:*' AND purchase_message_id NOT GLOB 'egg:*'))
    ORDER BY id LIMIT 1
  `).get(owner, reset?.id ?? 0, FEED_BATCH_REASON, account.created);
  if (!first) return 'review';
  if (first.stamp < issuedAt) return 'current';
  // An egg order already in flight can request private review in this
  // same park. Keep the existing expiry rule for Feed All.
  return allowHub ? 'review' : 'expired';
}

// A compact key for a player's current park and reset period fits alongside the quote in a Discord button.
export function parkControlKey(ctx: Ctx, userId: string): string | undefined {
  const park = ctx.db.$client.prepare<[string, string], { instance: string | null; reset: number | null }>(
    `SELECT park_instance AS instance, (SELECT MAX(id) FROM tx_log WHERE user_id = users.discord_id AND reason = ?) AS reset
       FROM users WHERE discord_id = ?`,
  ).get(RESET_MARKER_REASON, userId);
  if (!park) return;
  return createHash('sha256').update(JSON.stringify([park.instance, park.reset])).digest('base64url').slice(0, 22);
}

// Legacy parks can have a predictable private key. Use a dedicated subkey
// for the public tag so it reveals no reset history. Rotating the bot
// credential retires these shortcuts without changing private park keys.
export function hatchControlKey(ctx: Ctx, park: string, messageId: string): string {
  const key = hkdfSync('sha256', ctx.config.token, '', 'Dino World/hatch-control/v1', 32);
  return createHmac('sha256', key).update(JSON.stringify([park, messageId])).digest('base64url').slice(0, 22);
}
