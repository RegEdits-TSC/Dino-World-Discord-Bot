ALTER TABLE `users` ADD `food_orders_after_ms` integer;
--> statement-breakpoint
-- Parks without a reset use their existing creation time. Select the last reset by ledger ID.
WITH latest AS (
  SELECT user_id, max(id) AS id FROM tx_log WHERE reason = 'admin:reset' GROUP BY user_id
)
UPDATE users SET food_orders_after_ms = max(users.created_at_ms, t.created_at_ms)
FROM latest JOIN tx_log t ON t.id = latest.id
WHERE users.discord_id = latest.user_id;
