CREATE TABLE `app_settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL,
	`updated_at` text NOT NULL,
	`updated_by` text
);
--> statement-breakpoint
CREATE TABLE `session_recordings` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`protocol` text NOT NULL,
	`format` text NOT NULL,
	`user_id` text NOT NULL,
	`username` text NOT NULL,
	`device_id` text,
	`device_name` text NOT NULL,
	`connection_id` text,
	`host` text NOT NULL,
	`file_name` text NOT NULL,
	`started_at` text NOT NULL,
	`ended_at` text,
	`size_bytes` integer DEFAULT 0 NOT NULL,
	`status` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `recordings_started` ON `session_recordings` (`started_at`);--> statement-breakpoint
CREATE INDEX `recordings_user` ON `session_recordings` (`user_id`);--> statement-breakpoint
CREATE INDEX `recordings_session` ON `session_recordings` (`session_id`);