CREATE TABLE `duel_answers` (
	`card` text PRIMARY KEY NOT NULL,
	`expires_at_ms` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `duel_answers_expiry` ON `duel_answers` (`expires_at_ms`);
--> statement-breakpoint
-- Older releases never recorded declines. Retire the last possible legacy
-- card on populated upgrades. A fresh card issued at migration gets a full
-- 15 minutes and expires one millisecond beyond this inclusive cutoff.
INSERT INTO duel_answers (card, expires_at_ms)
SELECT 'retired-through', CAST(unixepoch('subsec') * 1000 AS INTEGER) + 900000 - 1
WHERE EXISTS (SELECT 1 FROM users);