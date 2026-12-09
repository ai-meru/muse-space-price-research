ALTER TABLE `products` ADD COLUMN `search_new` integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE `products` ADD COLUMN `search_used` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `products` ADD COLUMN `kakaku_url` text;
--> statement-breakpoint
ALTER TABLE `offers` ADD COLUMN `condition` text DEFAULT 'new' NOT NULL;
--> statement-breakpoint
ALTER TABLE `offers` ADD COLUMN `source` text DEFAULT 'manual' NOT NULL;
--> statement-breakpoint
ALTER TABLE `findings` ADD COLUMN `condition` text DEFAULT 'unknown' NOT NULL;
