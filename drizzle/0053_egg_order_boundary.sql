ALTER TABLE `food_order_clock` ADD `latest_egg_at_ms` integer;--> statement-breakpoint
ALTER TABLE `food_order_clock` ADD `expired_egg_at_ms` integer;--> statement-breakpoint
ALTER TABLE `food_order_clock` ADD `egg_release_at_ms` integer;--> statement-breakpoint
ALTER TABLE `users` ADD `egg_retired_through_ms` integer;--> statement-breakpoint
ALTER TABLE `users` ADD `egg_review_through_ms` integer;--> statement-breakpoint
ALTER TABLE `users` ADD `egg_orders_after_ms` integer;--> statement-breakpoint
-- Earlier one-step egg charges have no Discord receipt key. Never repeat
-- an order issued before this upgrade, including the cutover millisecond.
UPDATE food_order_clock SET egg_release_at_ms = CAST(unixepoch('subsec') * 1000 AS INTEGER) WHERE id = 1;