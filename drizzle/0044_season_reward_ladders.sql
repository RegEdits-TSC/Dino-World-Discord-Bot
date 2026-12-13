CREATE TABLE `season_reward_ladders` (
	`first_season` integer PRIMARY KEY NOT NULL,
	`rungs` text NOT NULL
);
--> statement-breakpoint
-- Existing season_claims store the zero-based position in this published array.
INSERT INTO season_reward_ladders(first_season, rungs) VALUES (0, '[
  {"points":50,"rewards":{"cash":3000}},
  {"points":125,"rewards":{"cash":6000,"food":{"foodId":"royal_greens","qty":20}}},
  {"points":225,"rewards":{"cash":8000,"shards":15}},
  {"points":350,"rewards":{"cash":10000,"eggRarity":"rare"}},
  {"points":475,"rewards":{"cash":12000,"shards":25}},
  {"points":600,"rewards":{"cash":12000,"food":{"foodId":"prime_steak","qty":40}}},
  {"points":700,"rewards":{"shards":30,"eggRarity":"epic"}},
  {"points":800,"rewards":{"cash":9000,"shards":40}}
]');
--> statement-breakpoint
CREATE TRIGGER guard_season_ladder_insert BEFORE INSERT ON season_reward_ladders
WHEN NEW.first_season <= CAST(unixepoch('now') / 2592000 AS INTEGER)
  OR EXISTS (SELECT 1 FROM season_progress WHERE season_index >= NEW.first_season)
BEGIN
  SELECT RAISE(ABORT, 'Only future season reward schedules can change');
END;
--> statement-breakpoint
CREATE TRIGGER guard_season_ladder_update BEFORE UPDATE ON season_reward_ladders
WHEN MIN(OLD.first_season, NEW.first_season) <= CAST(unixepoch('now') / 2592000 AS INTEGER)
  OR EXISTS (SELECT 1 FROM season_progress WHERE season_index >= MIN(OLD.first_season, NEW.first_season))
BEGIN
  SELECT RAISE(ABORT, 'Only future season reward schedules can change');
END;
--> statement-breakpoint
CREATE TRIGGER guard_season_ladder_delete BEFORE DELETE ON season_reward_ladders
WHEN OLD.first_season <= CAST(unixepoch('now') / 2592000 AS INTEGER)
  OR EXISTS (SELECT 1 FROM season_progress WHERE season_index >= OLD.first_season)
BEGIN
  SELECT RAISE(ABORT, 'Only future season reward schedules can change');
END;
