ALTER TABLE `offers` ADD COLUMN `ends_at` integer;
--> statement-breakpoint
ALTER TABLE `findings` ADD COLUMN `ends_at` integer;
--> statement-breakpoint
ALTER TABLE `price_history` ADD COLUMN `best_auction_effective_price` integer;
--> statement-breakpoint
ALTER TABLE `price_history` ADD COLUMN `best_auction_store` text;
