CREATE TABLE `game_control_epoch` (
	`id` integer PRIMARY KEY NOT NULL,
	`after_ms` integer NOT NULL,
	CONSTRAINT "single_control_epoch" CHECK("game_control_epoch"."id" = 1 AND "game_control_epoch"."after_ms" > 0)
);
