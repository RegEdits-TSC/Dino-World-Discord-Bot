ALTER TABLE `food_order_clock` ADD `dig_release_at_ms` integer;--> statement-breakpoint
ALTER TABLE `users` ADD `dig_review_through_ms` integer;--> statement-breakpoint
ALTER TABLE `users` ADD `hub_verified_at_ms` integer;--> statement-breakpoint
-- These openings already committed on the previous version.
UPDATE users SET hub_verified_at_ms = hub_opened_at_ms WHERE hub_opened_at_ms IS NOT NULL;--> statement-breakpoint
-- Legacy slash departures have no order key. Retire commands through the upgrade.
UPDATE food_order_clock SET dig_release_at_ms = CAST(unixepoch('subsec') * 1000 AS INTEGER) WHERE id = 1;