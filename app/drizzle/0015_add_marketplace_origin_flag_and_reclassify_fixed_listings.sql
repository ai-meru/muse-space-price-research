ALTER TABLE `offers` ADD COLUMN `is_marketplace` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `findings` ADD COLUMN `is_marketplace` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
UPDATE `offers` SET `is_marketplace` = 1 WHERE `condition` = 'marketplace';
--> statement-breakpoint
UPDATE `findings` SET `is_marketplace` = 1 WHERE `condition` = 'marketplace';
