ALTER TABLE products ADD COLUMN watch_interval_hours INTEGER NOT NULL DEFAULT 24;
--> statement-breakpoint
ALTER TABLE products ADD COLUMN notify_enabled INTEGER NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE products ADD COLUMN notify_on_target INTEGER NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE products ADD COLUMN notify_on_price_drop INTEGER NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE products ADD COLUMN last_notified_price INTEGER;
--> statement-breakpoint
CREATE TABLE notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL REFERENCES products(id),
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  price INTEGER,
  previous_price INTEGER,
  store TEXT,
  is_read INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
