ALTER TABLE `assets` ADD `retired_at` text;--> statement-breakpoint
ALTER TABLE `assets` ADD `retired_reason` text;--> statement-breakpoint
ALTER TABLE `assets` ADD `retired_by` text;--> statement-breakpoint
ALTER TABLE `assets` ADD `missing_reports` integer DEFAULT 0 NOT NULL;