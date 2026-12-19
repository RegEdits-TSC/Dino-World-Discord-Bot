CREATE TABLE `owner_actions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`role` text NOT NULL,
	`action` text NOT NULL,
	`created_at_ms` integer NOT NULL,
	`changes` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`discord_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `owner_actions_park` ON `owner_actions` (`user_id`,`id`);--> statement-breakpoint
CREATE INDEX `owner_actions_expiry` ON `owner_actions` (`created_at_ms`);