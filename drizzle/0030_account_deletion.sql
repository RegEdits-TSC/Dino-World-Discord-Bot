CREATE TABLE `account_deletion_requests` (
	`user_id` text PRIMARY KEY NOT NULL,
	`token` text NOT NULL,
	`expires_at_ms` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `personal_duel_results` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`result` text NOT NULL,
	`elo_delta` integer NOT NULL,
	`mode` text NOT NULL,
	`created_at_ms` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`discord_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `personal_duels_user` ON `personal_duel_results` (`user_id`);
--> statement-breakpoint
ALTER TABLE `users` ADD `park_instance` text;
--> statement-breakpoint
CREATE TABLE `personal_offer_usage` (
	`user_id` text NOT NULL,
	`offered_at_ms` integer NOT NULL,
	`quantity` integer NOT NULL,
	PRIMARY KEY(`user_id`, `offered_at_ms`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`discord_id`) ON UPDATE no action ON DELETE cascade
);
