CREATE TABLE `park_tour_shares` (
	`grant_id` text NOT NULL,
	`guild_id` text NOT NULL,
	`user_id` text NOT NULL,
	PRIMARY KEY(`guild_id`, `user_id`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`discord_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `park_tour_shares_user` ON `park_tour_shares` (`user_id`);