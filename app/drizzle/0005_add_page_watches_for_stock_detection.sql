ALTER TABLE notifications ADD COLUMN page_watch_id INTEGER;
--> statement-breakpoint
CREATE TABLE page_watches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL REFERENCES products(id),
  label TEXT NOT NULL,
  url TEXT NOT NULL,
  include_keywords TEXT,
  exclude_keywords TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  interval_minutes INTEGER NOT NULL DEFAULT 30,
  notify_enabled INTEGER NOT NULL DEFAULT 1,
  notify_on_in_stock INTEGER NOT NULL DEFAULT 1,
  notify_on_any_change INTEGER NOT NULL DEFAULT 0,
  last_hash TEXT,
  last_text_snippet TEXT,
  last_status TEXT NOT NULL DEFAULT 'unknown',
  last_matched_keywords TEXT,
  last_error TEXT,
  last_checked_at INTEGER,
  last_changed_at INTEGER,
  last_notified_hash TEXT,
  last_notified_status TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE page_watch_checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  page_watch_id INTEGER NOT NULL REFERENCES page_watches(id),
  status TEXT NOT NULL,
  hash TEXT,
  snippet TEXT,
  matched_keywords TEXT,
  error TEXT,
  checked_at INTEGER NOT NULL
);
