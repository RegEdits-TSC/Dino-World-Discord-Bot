CREATE TABLE `duel_answers` (
	`card` text PRIMARY KEY NOT NULL,
	`expires_at_ms` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `duel_answers_expiry` ON `duel_answers` (`expires_at_ms`);