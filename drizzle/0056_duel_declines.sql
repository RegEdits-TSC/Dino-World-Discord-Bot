CREATE TABLE `duel_declines` (
	`card` text PRIMARY KEY NOT NULL,
	`expires_at_ms` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `duel_declines_expiry` ON `duel_declines` (`expires_at_ms`);