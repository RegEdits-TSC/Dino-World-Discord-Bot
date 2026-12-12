ALTER TABLE `dinos` ADD `stored_hunger_age_ms` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
-- Existing stored dinos keep the hunger they had at cutover. New arrivals start with zero drain.
UPDATE dinos SET stored_hunger_age_ms = max(0, CAST(round(unixepoch('subsec') * 1000) AS INTEGER) - last_fed_at_ms)
WHERE lot_id IS NULL;
