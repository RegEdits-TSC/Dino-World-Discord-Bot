ALTER TABLE `users` ADD `food_orders_after_ms` integer;
--> statement-breakpoint
-- Enroll existing parks using their opening time or latest reset. New parks enroll via /hub.
WITH latest AS (
  SELECT user_id, max(id) AS id FROM tx_log WHERE reason = 'admin:reset' GROUP BY user_id
)
UPDATE users SET food_orders_after_ms = max(users.created_at_ms, t.created_at_ms)
FROM latest JOIN tx_log t ON t.id = latest.id
WHERE users.discord_id = latest.user_id;
--> statement-breakpoint
UPDATE users SET food_orders_after_ms = created_at_ms WHERE food_orders_after_ms IS NULL;
--> statement-breakpoint
CREATE TABLE `food_order_clock` (
	`id` integer PRIMARY KEY NOT NULL,
	`latest_at_ms` integer NOT NULL
);
