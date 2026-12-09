ALTER TABLE products ADD COLUMN watch_interval_minutes INTEGER NOT NULL DEFAULT 1440;
--> statement-breakpoint
UPDATE products SET watch_interval_minutes = watch_interval_hours * 60;
