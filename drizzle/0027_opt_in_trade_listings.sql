ALTER TABLE `dinos` ADD `trade_listed` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `eggs` ADD `trade_listed` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `food_inventory` ADD `listed_qty` integer DEFAULT 0 NOT NULL;