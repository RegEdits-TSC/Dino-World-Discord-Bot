ALTER TABLE `tx_log` ADD `purchase_message_id` text;--> statement-breakpoint
ALTER TABLE `tx_log` ADD `purchased_egg_id` integer;--> statement-breakpoint
CREATE UNIQUE INDEX `tx_log_purchase_message` ON `tx_log` (`purchase_message_id`) WHERE "tx_log"."purchase_message_id" is not null;