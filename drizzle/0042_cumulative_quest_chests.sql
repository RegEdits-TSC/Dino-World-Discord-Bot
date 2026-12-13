CREATE TABLE `quest_chest_dates` (
	`user_id` text NOT NULL,
	`day_key` text NOT NULL,
	PRIMARY KEY(`user_id`, `day_key`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`discord_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `users` ADD `quest_chest_days` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
UPDATE users SET quest_chest_days = quest_streak_best WHERE quest_streak_best > 0;
--> statement-breakpoint
-- The streak clock can move under owner fast-forward. Paid receipts and board dates do not.
-- A reset retains old ledger entries but starts a different park for the same Discord ID.
WITH last_reset AS (
  SELECT user_id, MAX(id) AS cutoff FROM tx_log WHERE reason = 'admin:reset' GROUP BY user_id
)
INSERT INTO quest_chest_dates (user_id, day_key)
SELECT q.user_id, q.day_key FROM daily_quests q WHERE q.claimed_at_ms IS NOT NULL AND q.slot >= 0
UNION
SELECT t.user_id, date(t.created_at_ms / 1000.0, 'unixepoch')
FROM tx_log t JOIN users u ON u.discord_id = t.user_id
LEFT JOIN last_reset r ON r.user_id = t.user_id
WHERE t.reason = 'quest:daily' AND t.id > COALESCE(r.cutoff, 0);
