ALTER TABLE price_history ADD COLUMN best_new_effective_price integer;
--> statement-breakpoint
ALTER TABLE price_history ADD COLUMN best_new_store text;
--> statement-breakpoint
ALTER TABLE price_history ADD COLUMN best_used_effective_price integer;
--> statement-breakpoint
ALTER TABLE price_history ADD COLUMN best_used_store text;
