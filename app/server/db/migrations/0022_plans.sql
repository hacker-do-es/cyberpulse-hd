PRAGMA foreign_keys=OFF;--> statement-breakpoint
/* Every company that exists before plans keeps everything it had (plan = 'full'). */
CREATE TABLE `__new_tenants` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`timezone` text DEFAULT 'Europe/Madrid' NOT NULL,
	`language` text DEFAULT 'es' NOT NULL,
	`ai_provider` text DEFAULT 'none' NOT NULL,
	`ai_model` text,
	`ai_key` text,
	`ai_base_url` text,
	`sla_kev_days` integer DEFAULT 7,
	`sla_critical_days` integer DEFAULT 15,
	`sla_high_days` integer DEFAULT 30,
	`sla_medium_days` integer DEFAULT 90,
	`sla_low_days` integer,
	`plan` text DEFAULT 'free' NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	`created_at` text DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT "tenants_ai_provider_check" CHECK("__new_tenants"."ai_provider" IN ('none', 'anthropic', 'openai')),
	CONSTRAINT "tenants_language_check" CHECK("__new_tenants"."language" IN ('en', 'es')),
	CONSTRAINT "tenants_plan_check" CHECK("__new_tenants"."plan" IN ('free', 'full'))
);
--> statement-breakpoint
INSERT INTO `__new_tenants`("id", "name", "timezone", "language", "ai_provider", "ai_model", "ai_key", "ai_base_url", "sla_kev_days", "sla_critical_days", "sla_high_days", "sla_medium_days", "sla_low_days", "plan", "active", "created_at") SELECT "id", "name", "timezone", "language", "ai_provider", "ai_model", "ai_key", "ai_base_url", "sla_kev_days", "sla_critical_days", "sla_high_days", "sla_medium_days", "sla_low_days", 'full', "active", "created_at" FROM `tenants`;--> statement-breakpoint
DROP TABLE `tenants`;--> statement-breakpoint
ALTER TABLE `__new_tenants` RENAME TO `tenants`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `tenants_name_nocase` ON `tenants` (lower("name"));
