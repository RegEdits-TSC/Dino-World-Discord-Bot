ALTER TABLE `users` ADD `last_shop_credit_day` integer;
--> statement-breakpoint
-- Preserve the lifetime total and its per-season offsets before switching Commerce sources.
INSERT INTO user_stats (user_id, stat, value)
SELECT user_id, 'shop_season_credits', value FROM user_stats WHERE stat = 'shop_purchases';
--> statement-breakpoint
UPDATE season_progress SET baselines = json_set(baselines, '$.shop_season_credits',
  COALESCE(json_extract(baselines, '$.shop_purchases'), 0));
--> statement-breakpoint
-- Older food orders could commit the debit before tracking the purchase.
-- Consume today only when the current park's ledger reconciles to its counter.
WITH resets AS (
  SELECT user_id, max(id) AS boundary FROM tx_log WHERE reason = 'admin:reset' GROUP BY user_id
), paid_actions AS (
  SELECT t.user_id, t.created_at_ms,
    row_number() OVER (PARTITION BY t.user_id ORDER BY t.id) AS ordinal,
    count(*) OVER (PARTITION BY t.user_id) AS total
  FROM tx_log t LEFT JOIN resets r ON r.user_id = t.user_id
  WHERE t.id > coalesce(r.boundary, 0) AND ((t.cash_delta < 0 AND (t.reason GLOB 'shop-food:*' OR t.reason GLOB 'shop-egg:*'))
       OR (t.shards_delta < 0 AND t.reason GLOB 'mythic:*'))
)
UPDATE users SET last_shop_credit_day = unixepoch() / 86400 WHERE discord_id IN (
  SELECT a.user_id FROM paid_actions a
  JOIN user_stats s ON s.user_id = a.user_id AND s.stat = 'shop_purchases'
  JOIN season_progress p ON p.user_id = a.user_id AND p.season_index = unixepoch() / 86400 / 30
  WHERE a.total = s.value AND a.ordinal > coalesce(json_extract(p.baselines, '$.shop_purchases'), 0)
    AND a.created_at_ms >= (unixepoch() / 86400) * 86400000
    AND a.created_at_ms < (unixepoch() / 86400 + 1) * 86400000
);
