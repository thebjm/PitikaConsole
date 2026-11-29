ALTER TABLE `session_recordings` ADD `storage` text DEFAULT '{"type":"staging"}' NOT NULL;--> statement-breakpoint
ALTER TABLE `session_recordings` ADD `storage_label` text DEFAULT 'Built-in recordings folder' NOT NULL;--> statement-breakpoint
ALTER TABLE `session_recordings` ADD `transfer` text DEFAULT 'stored' NOT NULL;--> statement-breakpoint
ALTER TABLE `session_recordings` ADD `transfer_error` text;--> statement-breakpoint
ALTER TABLE `session_recordings` ADD `transfer_attempts` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `session_recordings` ADD `next_attempt_at` text;--> statement-breakpoint
CREATE INDEX `recordings_transfer` ON `session_recordings` (`transfer`);