CREATE TABLE `asset_findings` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`tenant_id` integer NOT NULL,
	`asset_id` integer NOT NULL,
	`vuln_id` text NOT NULL,
	`cve_id` text,
	`technology` text,
	`version` text,
	`sources` text NOT NULL,
	`fixed_in` text,
	`severity` text,
	`cvss` real,
	`url` text,
	`first_seen_at` text NOT NULL,
	`last_seen_at` text NOT NULL,
	`resolved_at` text,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`asset_id`) REFERENCES `assets`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_asset_findings_asset_vuln` ON `asset_findings` (`asset_id`,`vuln_id`);--> statement-breakpoint
CREATE INDEX `idx_asset_findings_tenant` ON `asset_findings` (`tenant_id`,`resolved_at`);--> statement-breakpoint
CREATE INDEX `idx_asset_findings_cve` ON `asset_findings` (`cve_id`);--> statement-breakpoint
CREATE TABLE `channel_sent_findings` (
	`channel_id` integer NOT NULL,
	`finding_id` integer NOT NULL,
	`sent_at` text DEFAULT CURRENT_TIMESTAMP,
	PRIMARY KEY(`channel_id`, `finding_id`),
	FOREIGN KEY (`channel_id`) REFERENCES `channels`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`finding_id`) REFERENCES `asset_findings`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `cve_intel` (
	`cve_id` text PRIMARY KEY NOT NULL,
	`kev` integer DEFAULT false NOT NULL,
	`kev_added` text,
	`kev_due` text,
	`kev_ransomware` integer DEFAULT false NOT NULL,
	`epss` real,
	`epss_percentile` real,
	`epss_at` text,
	`updated_at` text
);
--> statement-breakpoint
CREATE INDEX `idx_cve_intel_kev` ON `cve_intel` (`kev`);--> statement-breakpoint
ALTER TABLE `channels` ADD `include_findings` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `channels` ADD `urgent_kev` integer DEFAULT false NOT NULL;