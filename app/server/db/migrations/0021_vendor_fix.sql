ALTER TABLE `asset_findings` ADD `no_fix` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `asset_findings` ADD `vendor_priority` text;--> statement-breakpoint
ALTER TABLE `stack_item_assets` ADD `osv_detail` text;--> statement-breakpoint
/* Distro packages already checked are checked again (by the next OSV pass) to learn whether each CVE has a vendor fix; their findings stay meanwhile. */
UPDATE `stack_item_assets` SET `osv_checked_at` = '2000-01-01 00:00:00' WHERE `osv_checked_at` IS NOT NULL AND (`package` LIKE 'Debian:%' OR `package` LIKE 'Ubuntu:%');
