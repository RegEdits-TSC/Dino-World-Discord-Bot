ALTER TABLE `users` ADD `food_orders_after_ms` integer;
--> statement-breakpoint
CREATE TABLE `food_order_clock` (
  `id` integer PRIMARY KEY NOT NULL,
  `latest_at_ms` integer DEFAULT 0 NOT NULL,
  `last_lifecycle_at_ms` integer
);
--> statement-breakpoint
-- Share one cutover time with all established parks, regardless of their historical game clocks.
INSERT INTO food_order_clock(id, latest_at_ms, last_lifecycle_at_ms)
SELECT 1, cutoff, cutoff FROM (SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER) AS cutoff)
WHERE EXISTS (SELECT 1 FROM users UNION ALL SELECT 1 FROM tx_log);
--> statement-breakpoint
UPDATE users SET food_orders_after_ms = (SELECT latest_at_ms FROM food_order_clock WHERE id = 1);
