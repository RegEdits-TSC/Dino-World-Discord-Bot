ALTER TABLE `guild_settings` ADD `world_news_attempt_day` integer;
--> statement-breakpoint
-- The legacy timer recorded a whole dispatch, with no per-server receipt. A due
-- timer can also have been interrupted between posting and completion. In either
-- case resume next UTC day for existing opted-in destinations.
UPDATE guild_settings SET world_news_attempt_day = unixepoch() / 86400
WHERE world_broadcast = 1 AND notify_channel_id IS NOT NULL AND EXISTS (
  SELECT 1 FROM timers WHERE kind = 'world_broadcast' AND (
    handled_at_ms >= (unixepoch() / 86400) * 86400000
    OR (handled_at_ms IS NULL AND fires_at_ms <= unixepoch() * 1000 + 999)
  )
);