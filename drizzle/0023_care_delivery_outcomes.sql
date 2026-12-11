ALTER TABLE `alerts_sent` ADD `delivery_state` text DEFAULT 'legacy' NOT NULL;--> statement-breakpoint
ALTER TABLE `alerts_sent` ADD `attempts` integer DEFAULT 0 NOT NULL;