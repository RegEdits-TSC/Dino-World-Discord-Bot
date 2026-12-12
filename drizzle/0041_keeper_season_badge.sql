CREATE TABLE `keeper_release` (
	`id` integer PRIMARY KEY NOT NULL,
	`first_season` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `season_progress` ADD `keeper_days` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `season_progress` ADD `keeper_day` integer;--> statement-breakpoint
ALTER TABLE `season_progress` ADD `keeper_actions` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
-- Pin one cutover for this database. A late install waits for its next full UTC season.
-- Absolute season 694 begins 2027-01-02 at 00:00 UTC.
INSERT INTO keeper_release (id, first_season)
VALUES (1, MAX(694, CAST(unixepoch('now') / 2592000 AS INTEGER) + 1,
  COALESCE((SELECT MAX(season_index) + 1 FROM season_progress), 694)));
