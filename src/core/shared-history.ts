import { lte, sql } from 'drizzle-orm';
import { schema, type Db } from './db/index.js';
import { TRADE_EXPIRY_MS } from '../data/trade.js';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

// The caller owns the reset or deletion transaction. Preserve each other
// player's own records before removing shared rows and releasing escrow.
// A reset keeps its ledger and daily pair marks. Account deletion separately
// erases that player's rows and also removes direct references in free text.
export function detachSharedHistory(tx: Tx, userId: string, now: number, operation: 'reset' | 'delete'): void {
  // Keep the surviving player's signed amounts, including individual food rows and
  // their reversal links. A legacy park reset may already have removed the trade row.
  const dealReasons = sql`SELECT 'trade:' || id FROM trades WHERE from_user = ${userId} OR to_user = ${userId}
    UNION SELECT reason FROM tx_log WHERE user_id = ${userId} AND reason GLOB 'trade:[0-9]*'`;
  // Batch receipts contain counts and catalog food keys only. A matching digit in
  // another park's food total is not a reference to this account.
  const directReference = operation === 'delete' ? sql`instr(note, ${userId}) > 0` : sql`0`;
  tx.run(sql`UPDATE tx_log SET note = NULL WHERE note IS NOT NULL AND
    (${directReference} OR reverses_id IN (SELECT id FROM tx_log WHERE reason IN (${dealReasons})))`);
  tx.run(sql`UPDATE tx_log SET reason = 'trade', note = NULL WHERE reason IN (${dealReasons})`);
  const since = now - TRADE_EXPIRY_MS;
  tx.delete(schema.personalOfferUsage).where(lte(schema.personalOfferUsage.offeredAt, since)).run();
  tx.run(sql`INSERT INTO personal_offer_usage (user_id, offered_at_ms, quantity)
    SELECT from_user, created_at_ms, count(*) FROM trades
    WHERE to_user = ${userId} AND created_at_ms > ${since} GROUP BY from_user, created_at_ms
    ON CONFLICT(user_id, offered_at_ms) DO UPDATE SET quantity = quantity + excluded.quantity`);
  tx.run(sql`DELETE FROM trades WHERE from_user = ${userId} OR to_user = ${userId}`);

  // Practice has a temporary lock only. Never turn it into a personal result.
  tx.run(sql`DELETE FROM practice_cooldowns WHERE challenger_id = ${userId} OR defender_id = ${userId}`);

  // Turn each shared match into a personal result before removing both identity links.
  tx.run(sql`INSERT INTO personal_duel_results (user_id, result, elo_delta, mode, created_at_ms)
    SELECT CASE WHEN challenger_id = ${userId} THEN defender_id ELSE challenger_id END,
      CASE WHEN defender_id = ${userId} OR result = 'draw' THEN result
        WHEN result = 'win' THEN 'loss' ELSE 'win' END,
      CASE WHEN challenger_id = ${userId} THEN -elo_delta ELSE elo_delta END, mode, created_at_ms
    FROM duels WHERE challenger_id = ${userId} OR defender_id = ${userId}`);
  tx.run(sql`DELETE FROM duels WHERE challenger_id = ${userId} OR defender_id = ${userId}`);
}
