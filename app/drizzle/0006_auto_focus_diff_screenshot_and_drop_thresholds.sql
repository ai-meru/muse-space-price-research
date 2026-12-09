ALTER TABLE `products` ADD COLUMN `notify_drop_amount` integer;
--> statement-breakpoint
ALTER TABLE `products` ADD COLUMN `notify_drop_percent` integer;
--> statement-breakpoint
ALTER TABLE `products` ADD COLUMN `last_candidate_price` integer;
--> statement-breakpoint
ALTER TABLE `page_watches` ADD COLUMN `auto_focus` integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE `page_watches` ADD COLUMN `focus_hash` text;
--> statement-breakpoint
ALTER TABLE `page_watches` ADD COLUMN `focus_snippet` text;
--> statement-breakpoint
ALTER TABLE `page_watches` ADD COLUMN `focus_label` text;
--> statement-breakpoint
ALTER TABLE `page_watches` ADD COLUMN `last_screenshot_key` text;
--> statement-breakpoint
ALTER TABLE `page_watch_checks` ADD COLUMN `focus_snippet` text;
--> statement-breakpoint
ALTER TABLE `page_watch_checks` ADD COLUMN `prev_focus_snippet` text;
--> statement-breakpoint
ALTER TABLE `page_watch_checks` ADD COLUMN `diff_added` text;
--> statement-breakpoint
ALTER TABLE `page_watch_checks` ADD COLUMN `diff_removed` text;
--> statement-breakpoint
ALTER TABLE `page_watch_checks` ADD COLUMN `screenshot_key` text;
