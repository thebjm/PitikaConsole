CREATE TABLE `vuln_findings` (
	`id` text PRIMARY KEY NOT NULL,
	`scan_id` text NOT NULL,
	`severity` text NOT NULL,
	`template_id` text NOT NULL,
	`name` text NOT NULL,
	`type` text NOT NULL,
	`host` text NOT NULL,
	`port` integer,
	`matched_at` text NOT NULL,
	`matcher_name` text,
	`cve_ids` text NOT NULL,
	`cwe_ids` text NOT NULL,
	`cvss_score` real,
	`description` text,
	`remediation` text,
	`references` text NOT NULL,
	`tags` text NOT NULL,
	`extracted` text NOT NULL,
	`found_at` text NOT NULL,
	FOREIGN KEY (`scan_id`) REFERENCES `vuln_scans`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `vuln_findings_scan_idx` ON `vuln_findings` (`scan_id`);--> statement-breakpoint
CREATE INDEX `vuln_findings_severity_idx` ON `vuln_findings` (`scan_id`,`severity`);--> statement-breakpoint
CREATE TABLE `vuln_scans` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`username` text NOT NULL,
	`profile` text NOT NULL,
	`options` text NOT NULL,
	`targets` text NOT NULL,
	`state` text NOT NULL,
	`percent` integer DEFAULT 0 NOT NULL,
	`requests` integer DEFAULT 0 NOT NULL,
	`total_requests` integer DEFAULT 0 NOT NULL,
	`counts` text NOT NULL,
	`engine_version` text,
	`templates_version` text,
	`started_at` text NOT NULL,
	`finished_at` text,
	`error` text
);
--> statement-breakpoint
CREATE INDEX `vuln_scans_user_idx` ON `vuln_scans` (`user_id`);--> statement-breakpoint
CREATE INDEX `vuln_scans_started_idx` ON `vuln_scans` (`started_at`);