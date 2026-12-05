CREATE TABLE `finding_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`tenant_id` integer NOT NULL,
	`finding_id` integer NOT NULL,
	`type` text NOT NULL,
	`from_value` text,
	`to_value` text,
	`note` text,
	`user_id` integer,
	`username` text,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`finding_id`) REFERENCES `asset_findings`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `idx_finding_events_finding` ON `finding_events` (`finding_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `idx_finding_events_tenant` ON `finding_events` (`tenant_id`,`created_at`);--> statement-breakpoint
ALTER TABLE `asset_findings` ADD `status` text DEFAULT 'open' NOT NULL;--> statement-breakpoint
ALTER TABLE `asset_findings` ADD `status_note` text;--> statement-breakpoint
ALTER TABLE `asset_findings` ADD `accepted_until` text;--> statement-breakpoint
ALTER TABLE `asset_findings` ADD `status_changed_at` text;--> statement-breakpoint
ALTER TABLE `asset_findings` ADD `assignee_id` integer REFERENCES users(id) ON DELETE SET NULL;--> statement-breakpoint
CREATE INDEX `idx_asset_findings_assignee` ON `asset_findings` (`assignee_id`);--> statement-breakpoint
ALTER TABLE `tenants` ADD `sla_kev_days` integer DEFAULT 7;--> statement-breakpoint
ALTER TABLE `tenants` ADD `sla_critical_days` integer DEFAULT 15;--> statement-breakpoint
ALTER TABLE `tenants` ADD `sla_high_days` integer DEFAULT 30;--> statement-breakpoint
ALTER TABLE `tenants` ADD `sla_medium_days` integer DEFAULT 90;--> statement-breakpoint
ALTER TABLE `tenants` ADD `sla_low_days` integer;