import { randomUUID } from 'node:crypto';
import { and, eq, gt, lte, sql } from 'drizzle-orm';
import { FEED_BATCH_REASON } from '../../core/economy.js';
import type { Ctx } from '../../core/context.js';
import { schema } from '../../core/db/index.js';
import { TRADE_EXPIRY_MS } from '../../data/trade.js';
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
    recordParkRemoval(ctx, issuedAt);

    // Keep the surviving player's signed amounts, including individual food rows and
    // their reversal links. A legacy park reset may already have removed the trade row.
    const dealReasons = sql`SELECT 'trade:' || id FROM trades WHERE from_user = ${userId} OR to_user = ${userId}
      UNION SELECT reason FROM tx_log WHERE user_id = ${userId} AND reason GLOB 'trade:[0-9]*'`;
    // Batch receipts contain counts and catalog food keys only. A matching digit in
    // another park's food total is not a reference to this account.
    tx.run(sql`UPDATE tx_log SET note = NULL WHERE note IS NOT NULL AND reason <> ${FEED_BATCH_REASON} AND
      (instr(note, ${userId}) > 0 OR reverses_id IN (SELECT id FROM tx_log WHERE reason IN (${dealReasons})))`);
    tx.run(sql`UPDATE tx_log SET reason = 'trade', note = NULL WHERE reason IN (${dealReasons})`);
    const since = ctx.now() - TRADE_EXPIRY_MS;
    tx.delete(schema.personalOfferUsage).where(lte(schema.personalOfferUsage.offeredAt, since)).run();
    tx.run(sql`INSERT INTO personal_offer_usage (user_id, offered_at_ms, quantity)
      SELECT from_user, created_at_ms, count(*) FROM trades
      WHERE to_user = ${userId} AND created_at_ms > ${since} GROUP BY from_user, created_at_ms
      ON CONFLICT(user_id, offered_at_ms) DO UPDATE SET quantity = quantity + excluded.quantity`);
    tx.run(sql`DELETE FROM trades WHERE from_user = ${userId} OR to_user = ${userId}`);

    // Turn each shared match into a personal result before removing both identity links.
    tx.run(sql`INSERT INTO personal_duel_results (user_id, result, elo_delta, mode, created_at_ms)
      SELECT CASE WHEN challenger_id = ${userId} THEN defender_id ELSE challenger_id END,
        CASE WHEN defender_id = ${userId} OR result = 'draw' THEN result
          WHEN result = 'win' THEN 'loss' ELSE 'win' END,
        CASE WHEN challenger_id = ${userId} THEN -elo_delta ELSE elo_delta END, mode, created_at_ms
      FROM duels WHERE challenger_id = ${userId} OR defender_id = ${userId}`);
    tx.run(sql`DELETE FROM duels WHERE challenger_id = ${userId} OR defender_id = ${userId}`);

    const owned = [schema.breedings, schema.expeditions, schema.eggs, schema.dinos, schema.lots,
      schema.foodInventory, schema.battleProgress, schema.dailyQuests, schema.userStats, schema.achievementClaims,
      schema.alertsSent, schema.speciesSeen, schema.seasonClaims, schema.seasonProgress, schema.attractions,
      schema.attendanceClaims, schema.userGuilds, schema.txLog, schema.timers] as const;
    for (const table of owned) tx.delete(table).where(eq(table.userId, userId)).run();
    // Foreign keys cascade to personal duel results, leaderboard consent and daily trade pairs.
    tx.delete(schema.users).where(eq(schema.users.discordId, userId)).run();
    return 'deleted';
  }, { behavior: 'immediate' });
  if (result === 'deleted') {
    forgetBattleSquads(userId);
    forgetRescueList(userId);
  }
  return result;
}
