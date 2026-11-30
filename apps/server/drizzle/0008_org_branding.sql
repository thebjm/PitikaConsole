CREATE TABLE `branding` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_name` text,
	`logo` blob,
	`logo_type` text,
	`logo_sha256` text,
	`logo_width` integer,
	`logo_height` integer,
	`updated_at` text NOT NULL,
	`updated_by` text
);
