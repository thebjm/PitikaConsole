CREATE TABLE `personal_connection_logins` (
	`user_id` text NOT NULL,
	`connection_id` text NOT NULL,
	`credential_id` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`connection_id`) REFERENCES `connections`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`credential_id`) REFERENCES `personal_credentials`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `personal_connection_logins_pk` ON `personal_connection_logins` (`user_id`,`connection_id`);--> statement-breakpoint
CREATE TABLE `personal_credentials` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`label` text NOT NULL,
	`username` text,
	`secret_type` text NOT NULL,
	`secret_blob` blob NOT NULL,
	`passphrase_blob` blob,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `personal_credentials_user` ON `personal_credentials` (`user_id`);--> statement-breakpoint
CREATE TABLE `personal_vaults` (
	`user_id` text PRIMARY KEY NOT NULL,
	`kdf_salt` blob NOT NULL,
	`kdf_memory_kib` integer NOT NULL,
	`kdf_iterations` integer NOT NULL,
	`kdf_parallelism` integer NOT NULL,
	`wrapped_key` blob NOT NULL,
	`public_key` blob NOT NULL,
	`must_change` integer DEFAULT false NOT NULL,
	`recovery_escrow` blob,
	`recovery_key_id` text,
	`pending_shared_key` blob,
	`pending_granted_by` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `vault_recovery` (
	`id` integer PRIMARY KEY NOT NULL,
	`key_id` text NOT NULL,
	`public_key` blob NOT NULL,
	`shared_escrow` blob,
	`created_at` text NOT NULL,
	`created_by` text
);
--> statement-breakpoint
ALTER TABLE `connections` ADD `sign_in` text DEFAULT 'shared' NOT NULL;--> statement-breakpoint
ALTER TABLE `connections` ADD `ad_username_format` text;--> statement-breakpoint
ALTER TABLE `connections` ADD `ad_domain` text;