CREATE TABLE `ext_domains` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`tenant_id` integer NOT NULL,
	`domain` text NOT NULL,
	`token` text NOT NULL,
	`verified_at` text,
	`asset_id` integer,
	`last_check_at` text,
	`last_error` text,
	`dns` text,
	`created_at` text DEFAULT CURRENT_TIMESTAMP,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`asset_id`) REFERENCES `assets`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_ext_domains_tenant_domain` ON `ext_domains` (`tenant_id`,`domain`);--> statement-breakpoint
CREATE TABLE `ext_hosts` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`tenant_id` integer NOT NULL,
	`domain_id` integer NOT NULL,
	`host` text NOT NULL,
	`live` integer DEFAULT false NOT NULL,
	`state` text,
	`first_seen_at` text NOT NULL,
	`last_seen_at` text NOT NULL,
	`last_check_at` text,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`domain_id`) REFERENCES `ext_domains`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_ext_hosts_domain_host` ON `ext_hosts` (`domain_id`,`host`);--> statement-breakpoint
CREATE INDEX `idx_ext_hosts_tenant` ON `ext_hosts` (`tenant_id`);