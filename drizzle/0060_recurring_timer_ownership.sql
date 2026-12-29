CREATE TABLE `timer_runs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`slot` text NOT NULL,
	`timer_id` integer NOT NULL,
	`heartbeat` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`timer_id`) REFERENCES `timers`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `timer_runs_slot_unique` ON `timer_runs` (`slot`);