ALTER TABLE `food_order_clock` ADD `latest_egg_at_ms` integer;--> statement-breakpoint
ALTER TABLE `food_order_clock` ADD `removal_count` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `users` ADD `egg_orders_after_ms` integer;