CREATE TABLE `trade_credit_pairs` (
	`day` integer NOT NULL,
	`first_user` text NOT NULL,
	`second_user` text NOT NULL,
	PRIMARY KEY(`day`, `first_user`, `second_user`),
	FOREIGN KEY (`first_user`) REFERENCES `users`(`discord_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`second_user`) REFERENCES `users`(`discord_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
-- Reconstruct both retained days of allowances from settlements, without changing rewards.
INSERT INTO trade_credit_pairs(day, first_user, second_user)
SELECT DISTINCT t.resolved_at_ms / 86400000, min(t.from_user, t.to_user), max(t.from_user, t.to_user)
FROM trades AS t
WHERE t.status = 'accepted'
  AND t.resolved_at_ms >= (unixepoch() / 86400 - 1) * 86400000
  AND t.resolved_at_ms < (unixepoch() / 86400 + 1) * 86400000
  AND (
    json_array_length(t.offer, '$.dinoIds') + json_array_length(t.request, '$.dinoIds')
      + json_array_length(t.offer, '$.eggIds') + json_array_length(t.request, '$.eggIds') > 0
    OR json_extract(t.offer, '$.cash') <> json_extract(t.request, '$.cash')
    OR EXISTS (
      SELECT food FROM (
        SELECT key AS food, value AS units FROM json_each(t.offer, '$.foods')
        UNION ALL
        SELECT key, -value FROM json_each(t.request, '$.foods')
      ) GROUP BY food HAVING sum(units) <> 0
    )
  );
