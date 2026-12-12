ALTER TABLE `users` ADD `last_shop_credit_day` integer;
--> statement-breakpoint
-- Preserve the lifetime total and its per-season offsets before switching Commerce sources.
INSERT INTO user_stats (user_id, stat, value)
SELECT user_id, 'shop_season_credits', value FROM user_stats WHERE stat = 'shop_purchases';
--> statement-breakpoint
UPDATE season_progress SET baselines = json_set(baselines, '$.shop_season_credits',
  COALESCE(json_extract(baselines, '$.shop_purchases'), 0));
--> statement-breakpoint
-- The last paid order since the most recent park reset has already used today's point.
UPDATE users SET last_shop_credit_day = unixepoch() / 86400
WHERE EXISTS (
  SELECT 1 FROM season_progress p JOIN user_stats s ON s.user_id = p.user_id
  WHERE p.user_id = users.discord_id AND p.season_index = unixepoch() / 86400 / 30
    AND s.stat = 'shop_purchases' AND s.value > COALESCE(json_extract(p.baselines, '$.shop_purchases'), 0)
) AND discord_id IN (
  SELECT user_id FROM tx_log
  WHERE created_at_ms >= (unixepoch() / 86400) * 86400000
    AND created_at_ms < (unixepoch() / 86400 + 1) * 86400000
    AND (reason = 'admin:reset'
      OR (cash_delta < 0 AND (reason GLOB 'shop-food:*' OR reason GLOB 'shop-egg:*'))
      OR (shards_delta < 0 AND reason GLOB 'mythic:*'))
  GROUP BY user_id
  HAVING max(CASE WHEN reason != 'admin:reset' THEN id ELSE 0 END)
       > max(CASE WHEN reason = 'admin:reset' THEN id ELSE 0 END)
);
