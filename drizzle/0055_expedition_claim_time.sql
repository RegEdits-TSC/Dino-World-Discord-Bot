ALTER TABLE `users` ADD `dig_claim_through_ms` integer;--> statement-breakpoint
ALTER TABLE `users` ADD `dig_claim_pending` integer DEFAULT false NOT NULL;--> statement-breakpoint
-- Prior slash claims could pay without recording a request timestamp.
UPDATE users SET dig_claim_through_ms = CAST(unixepoch('subsec') * 1000 AS INTEGER);