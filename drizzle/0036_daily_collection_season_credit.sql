ALTER TABLE `users` ADD `last_collection_credit_day` integer;
--> statement-breakpoint
-- Preserve the lifetime total and its per-season offsets before switching collection sources.
INSERT INTO user_stats (user_id, stat, value)
SELECT user_id, 'collection_season_credits', value FROM user_stats WHERE stat = 'income_collections';
--> statement-breakpoint
UPDATE season_progress SET baselines = json_set(baselines, '$.collection_season_credits',
  COALESCE(json_extract(baselines, '$.income_collections'), 0));
--> statement-breakpoint
-- Ledger IDs, including resets, stay ordered even when the clock goes backward.
WITH resets AS (
  SELECT user_id, max(id) AS boundary FROM tx_log WHERE reason = 'admin:reset' GROUP BY user_id
)
UPDATE users SET last_collection_credit_day = unixepoch() / 86400 WHERE discord_id IN (
  SELECT t.user_id FROM tx_log t LEFT JOIN resets r ON t.user_id = r.user_id
  JOIN user_stats s ON s.user_id = t.user_id AND s.stat = 'income_collections'
  JOIN season_progress p ON p.user_id = t.user_id AND p.season_index = unixepoch() / 86400 / 30
  WHERE t.id > coalesce(r.boundary, 0) AND t.reason = 'collect' AND t.cash_delta > 0
    AND t.created_at_ms >= (unixepoch() / 86400) * 86400000
    AND t.created_at_ms < (unixepoch() / 86400 + 1) * 86400000
    AND s.value > coalesce(json_extract(p.baselines, '$.income_collections'), 0)
);
