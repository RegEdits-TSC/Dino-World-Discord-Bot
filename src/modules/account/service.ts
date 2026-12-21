import { randomUUID } from 'node:crypto';
import { and, eq, gt, lte, sql } from 'drizzle-orm';
import type { Ctx } from '../../core/context.js';
import { schema } from '../../core/db/index.js';
import { detachSharedHistory } from '../../core/shared-history.js';
import { recordParkRemoval } from '../park/control-key.js';
import { forgetRescueList } from '../care/rescue-list.js';
import { forgetBattleSquads } from '../battles/index.js';

const requests = schema.accountDeletionRequests;
const CONFIRM_MS = 5 * 60_000;

export function beginDeletion(ctx: Ctx, userId: string): string | undefined {
  return ctx.db.transaction((tx) => {
    tx.delete(requests).where(lte(requests.expiresAt, ctx.now())).run();
    // Legacy presence and financial records can exist independently of a park.
    const found = tx.get(sql`SELECT 1 FROM users WHERE discord_id = ${userId}
      UNION ALL SELECT 1 FROM user_guilds WHERE user_id = ${userId}
      UNION ALL SELECT 1 FROM tx_log WHERE user_id = ${userId}
      UNION ALL SELECT 1 FROM timers WHERE user_id = ${userId} LIMIT 1`);
    if (!found) return;
    const token = randomUUID();
    const expiresAt = ctx.now() + CONFIRM_MS;
    tx.insert(requests).values({ userId, token, expiresAt })
      .onConflictDoUpdate({ target: requests.userId, set: { token, expiresAt } }).run();
    return token;
  }, { behavior: 'immediate' });
}

export function resolveDeletion(ctx: Ctx, userId: string, token: string, confirm: boolean, issuedAt = ctx.now()) {
  const result = ctx.db.transaction((tx) => {
    const consumed = tx.delete(requests).where(and(eq(requests.userId, userId),
      eq(requests.token, token), gt(requests.expiresAt, ctx.now()))).run();
    if (!consumed.changes) return 'expired';
    if (!confirm) return 'cancelled';

    detachSharedHistory(tx, userId, ctx.now(), 'delete');

    const owned = [schema.breedings, schema.expeditions, schema.eggs, schema.dinos, schema.lots,
      schema.foodInventory, schema.battleProgress, schema.dailyQuests, schema.userStats, schema.achievementClaims,
      schema.alertsSent, schema.speciesSeen, schema.seasonClaims, schema.seasonProgress, schema.attractions,
      schema.attendanceClaims, schema.userGuilds, schema.txLog, schema.timers] as const;
    for (const table of owned) tx.delete(table).where(eq(table.userId, userId)).run();
    // Foreign keys cascade to quest chest dates, personal duel results, leaderboard consent and daily trade pairs.
    const applied = recordParkRemoval(ctx, issuedAt, userId);
    // Only deletion loses the park's own fight cutoff. Preserve an anonymous
    // maximum, including refusals tied to opening, before removing the row.
    ctx.db.$client.prepare(`UPDATE food_order_clock SET retired_fight_at_ms = max(
      coalesce(retired_fight_at_ms, 0), ?, coalesce((
        SELECT max(created_at_ms, coalesce(fight_through_ms, 0)) FROM users WHERE discord_id = ?
      ), 0)
    ) WHERE id = 1`).run(applied, userId);
    tx.delete(schema.users).where(eq(schema.users.discordId, userId)).run();
    return 'deleted';
  }, { behavior: 'immediate' });
  if (result === 'deleted') {
    forgetBattleSquads(userId);
    forgetRescueList(userId);
  }
  return result;
}
