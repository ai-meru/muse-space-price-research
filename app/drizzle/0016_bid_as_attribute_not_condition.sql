ALTER TABLE `offers` ADD COLUMN `is_bid` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `findings` ADD COLUMN `is_bid` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
UPDATE `offers` SET `is_bid` = 1, `is_marketplace` = 1, `condition` = 'marketplace' WHERE `condition` = 'auction';
--> statement-breakpoint
UPDATE `findings` SET `is_bid` = 1, `is_marketplace` = 1, `condition` = 'marketplace' WHERE `condition` = 'auction';
