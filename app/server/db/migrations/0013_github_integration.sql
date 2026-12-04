CREATE TABLE `github_alerts` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`tenant_id` integer NOT NULL,
	`asset_id` integer NOT NULL,
	`number` integer NOT NULL,
	`ghsa_id` text,
	`cve_id` text,
	`ecosystem` text,
	`package` text,
	`manifest` text,
	`severity` text,
	`relationship` text,
	`summary` text,
	`vulnerable_range` text,
	`fixed_in` text,
	`url` text,
	`opened_at` text,
	`synced_at` text,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`asset_id`) REFERENCES `assets`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_github_alerts_asset_number` ON `github_alerts` (`asset_id`,`number`);--> statement-breakpoint
CREATE INDEX `idx_github_alerts_tenant` ON `github_alerts` (`tenant_id`);--> statement-breakpoint
CREATE TABLE `github_connections` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`tenant_id` integer NOT NULL,
	`name` text NOT NULL,
	`kind` text NOT NULL,
	`owner` text,
	`secret` text NOT NULL,
	`app_id` text,
	`installation_id` text,
	`include_forks` integer DEFAULT false NOT NULL,
	`include_archived` integer DEFAULT false NOT NULL,
	`dependabot` integer DEFAULT true NOT NULL,
	`status` text DEFAULT 'never' NOT NULL,
	`last_sync_at` text,
	`last_error` text,
	`repo_count` integer DEFAULT 0 NOT NULL,
	`created_by` integer,
	`created_at` text DEFAULT CURRENT_TIMESTAMP,
	`updated_at` text DEFAULT CURRENT_TIMESTAMP,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "github_connections_kind_check" CHECK("github_connections"."kind" IN ('pat', 'app'))
);
--> statement-breakpoint
CREATE INDEX `idx_github_connections_tenant` ON `github_connections` (`tenant_id`);--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_assets` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`tenant_id` integer NOT NULL,
	`name` text NOT NULL,
	`type` text DEFAULT 'other' NOT NULL,
	`criticality` text DEFAULT 'medium' NOT NULL,
	`environment` text,
	`hostname` text,
	`ip` text,
	`brand` text,
	`model` text,
	`owner` text,
	`notes` text,
	`created_at` text DEFAULT CURRENT_TIMESTAMP,
	`updated_at` text DEFAULT CURRENT_TIMESTAMP,
	`agent_id` text,
	`agent_version` text,
	`os_name` text,
	`os_version` text,
	`last_report_at` text,
	`parent_asset_id` integer,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`parent_asset_id`) REFERENCES `assets`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "assets_type_check" CHECK("__new_assets"."type" IN ('server', 'workstation', 'laptop', 'network', 'firewall', 'cloud', 'saas', 'application', 'database', 'mobile', 'iot', 'identity', 'monitoring', 'cicd', 'automation', 'siem', 'vpn', 'dns', 'proxy', 'security', 'container', 'repository', 'other')),
	CONSTRAINT "assets_criticality_check" CHECK("__new_assets"."criticality" IN ('low', 'medium', 'high'))
);
--> statement-breakpoint
INSERT INTO `__new_assets`("id", "tenant_id", "name", "type", "criticality", "environment", "hostname", "ip", "brand", "model", "owner", "notes", "created_at", "updated_at", "agent_id", "agent_version", "os_name", "os_version", "last_report_at", "parent_asset_id") SELECT "id", "tenant_id", "name", "type", "criticality", "environment", "hostname", "ip", "brand", "model", "owner", "notes", "created_at", "updated_at", "agent_id", "agent_version", "os_name", "os_version", "last_report_at", "parent_asset_id" FROM `assets`;--> statement-breakpoint
DROP TABLE `assets`;--> statement-breakpoint
ALTER TABLE `__new_assets` RENAME TO `assets`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `idx_assets_tenant_agent` ON `assets` (`tenant_id`,`agent_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `idx_assets_tenant_name` ON `assets` (`tenant_id`,"name" COLLATE NOCASE);