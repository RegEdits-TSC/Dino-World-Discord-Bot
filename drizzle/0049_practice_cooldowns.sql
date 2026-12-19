CREATE TABLE `practice_cooldowns` (
	`challenger_id` text NOT NULL,
	`defender_id` text NOT NULL,
	`until_ms` integer NOT NULL,
	PRIMARY KEY(`challenger_id`, `defender_id`),
	FOREIGN KEY (`challenger_id`) REFERENCES `users`(`discord_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`defender_id`) REFERENCES `users`(`discord_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `practice_defender` ON `practice_cooldowns` (`defender_id`);--> statement-breakpoint
CREATE INDEX `practice_expiry` ON `practice_cooldowns` (`until_ms`);