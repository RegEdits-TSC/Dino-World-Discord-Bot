ALTER TABLE `food_order_clock` ADD `dig_release_at_ms` integer;--> statement-breakpoint
ALTER TABLE `users` ADD `dig_review_through_ms` integer;--> statement-breakpoint
ALTER TABLE `users` ADD `hub_verified_at_ms` integer;--> statement-breakpoint
-- Legacy slash departures have no order key. Retire commands through the upgrade.
UPDATE food_order_clock SET dig_release_at_ms = CAST(unixepoch('subsec') * 1000 AS INTEGER) WHERE id = 1;--> statement-breakpoint
-- Only the upgrade proves that a historical Hub opening committed.
UPDATE users SET hub_verified_at_ms = (SELECT dig_release_at_ms FROM food_order_clock WHERE id = 1)
WHERE hub_opened_at_ms IS NOT NULL;