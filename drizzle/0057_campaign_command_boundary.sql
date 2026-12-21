ALTER TABLE `food_order_clock` ADD `retired_fight_at_ms` integer;--> statement-breakpoint
ALTER TABLE `users` ADD `fight_through_ms` integer;--> statement-breakpoint
-- Retire requests made before the old writers stopped. Nothing is debited or replayed.
UPDATE food_order_clock SET retired_fight_at_ms = CAST(unixepoch('subsec') * 1000 AS INTEGER) WHERE id = 1;--> statement-breakpoint
UPDATE users SET fight_through_ms = (SELECT retired_fight_at_ms FROM food_order_clock WHERE id = 1);
