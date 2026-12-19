CREATE TABLE `trade_season_release` (
	`id` integer PRIMARY KEY NOT NULL,
	`first_season` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `season_progress` ADD `trade_credit_day` integer;--> statement-breakpoint
ALTER TABLE `season_progress` ADD `trade_credits` integer;
--> statement-breakpoint
-- Publish one start date for all parks. Never change an already opened season.
INSERT INTO trade_season_release (id, first_season)
VALUES (1, MAX(CAST(unixepoch('now') / 2592000 AS INTEGER) + 1,
  COALESCE((SELECT MAX(season_index) + 1 FROM season_progress), 0)));
