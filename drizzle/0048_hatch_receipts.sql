CREATE TABLE `hatch_receipts` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`egg_id` integer NOT NULL,
	`dino_id` integer NOT NULL,
	`species_id` text NOT NULL,
	`source` text NOT NULL,
	`via_trade` integer NOT NULL,
	`hatched_at_ms` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`discord_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `hatch_receipts_park` ON `hatch_receipts` (`user_id`,`id`);--> statement-breakpoint
CREATE INDEX `hatch_receipts_expiry` ON `hatch_receipts` (`hatched_at_ms`);