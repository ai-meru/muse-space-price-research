ALTER TABLE `products` ADD COLUMN `search_marketplace` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `price_history` ADD COLUMN `best_marketplace_effective_price` integer;
--> statement-breakpoint
ALTER TABLE `price_history` ADD COLUMN `best_marketplace_store` text;
