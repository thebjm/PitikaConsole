CREATE TABLE `mfa_group_rules` (
	`group_id` text PRIMARY KEY NOT NULL,
	`requirement` text NOT NULL,
	FOREIGN KEY (`group_id`) REFERENCES `user_groups`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `mfa_policy` (
	`id` integer PRIMARY KEY NOT NULL,
	`mode` text NOT NULL,
	`default_requirement` text NOT NULL,
	`role_rules` text NOT NULL,
	`updated_at` text NOT NULL,
	`updated_by` text
);
--> statement-breakpoint
CREATE TABLE `mfa_user_rules` (
	`user_id` text PRIMARY KEY NOT NULL,
	`requirement` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
