ALTER TABLE `users` ADD `pending_park_cash` real DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `users` ADD `income_settled_at_ms` integer;--> statement-breakpoint
ALTER TABLE `users` ADD `legacy_income_until_ms` integer;--> statement-breakpoint
ALTER TABLE `users` ADD `income_window_start_ms` integer;--> statement-breakpoint
-- The application materializes this legacy quote before serving any players.
UPDATE users SET legacy_income_until_ms = CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER);
