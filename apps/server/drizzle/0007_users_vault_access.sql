CREATE TABLE `access_grants` (
	`id` text PRIMARY KEY NOT NULL,
	`principal_type` text NOT NULL,
	`principal_id` text NOT NULL,
	`target_type` text NOT NULL,
	`target_id` text,
	`created_at` text NOT NULL,
	`created_by` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `access_grants_unique` ON `access_grants` (`principal_type`,`principal_id`,`target_type`,`target_id`);--> statement-breakpoint
CREATE INDEX `access_grants_principal` ON `access_grants` (`principal_type`,`principal_id`);--> statement-breakpoint
CREATE TABLE `email_tokens` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`purpose` text NOT NULL,
	`created_at` text NOT NULL,
	`expires_at` text NOT NULL,
	`used_at` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `email_tokens_user` ON `email_tokens` (`user_id`);--> statement-breakpoint
CREATE TABLE `mfa_recovery_codes` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`code_hash` text NOT NULL,
	`used_at` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `mfa_recovery_codes_user` ON `mfa_recovery_codes` (`user_id`);--> statement-breakpoint
CREATE TABLE `user_group_members` (
	`group_id` text NOT NULL,
	`user_id` text NOT NULL,
	`source` text DEFAULT 'manual' NOT NULL,
	FOREIGN KEY (`group_id`) REFERENCES `user_groups`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `user_group_members_pk` ON `user_group_members` (`group_id`,`user_id`);--> statement-breakpoint
CREATE INDEX `user_group_members_user` ON `user_group_members` (`user_id`);--> statement-breakpoint
CREATE TABLE `user_groups` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`builtin` text,
	`ldap_group` text,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `user_groups_name_nocase` ON `user_groups` ("name" COLLATE NOCASE);--> statement-breakpoint
CREATE TABLE `vault_user_keys` (
	`user_id` text PRIMARY KEY NOT NULL,
	`kdf_salt` blob NOT NULL,
	`kdf_memory_kib` integer NOT NULL,
	`kdf_iterations` integer NOT NULL,
	`kdf_parallelism` integer NOT NULL,
	`wrapped_key` blob NOT NULL,
	`must_change` integer DEFAULT false NOT NULL,
	`granted_by` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `users` ADD `email` text;--> statement-breakpoint
ALTER TABLE `users` ADD `is_superuser` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `users` ADD `password_change_required` integer DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `users_email_nocase` ON `users` ("email" COLLATE NOCASE) WHERE "users"."email" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `users_single_superuser` ON `users` (`is_superuser`) WHERE "users"."is_superuser" = 1;--> statement-breakpoint
ALTER TABLE `vault_meta` ADD `version` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `vault_meta` ADD `legacy_open` integer DEFAULT true NOT NULL;--> statement-breakpoint
-- Device allocation: the built-in "Everyone" group (every user, implicitly) keeps access to all
-- devices, so operators and viewers see exactly what they saw before the upgrade. Remove that
-- grant on the Access page to start allocating devices per user or group.
INSERT INTO `user_groups` (`id`, `name`, `description`, `builtin`, `ldap_group`, `created_at`)
VALUES ('00000000-0000-7000-8000-000000000001', 'Everyone', 'Every user, always (built in).', 'everyone', NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));--> statement-breakpoint
INSERT INTO `access_grants` (`id`, `principal_type`, `principal_id`, `target_type`, `target_id`, `created_at`, `created_by`)
VALUES ('00000000-0000-7000-8000-000000000002', 'group', '00000000-0000-7000-8000-000000000001', 'all', NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NULL);
