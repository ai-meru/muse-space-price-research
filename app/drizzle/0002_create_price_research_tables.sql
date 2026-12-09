DROP TABLE IF EXISTS entries;
--> statement-breakpoint
CREATE TABLE products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'その他',
  brand TEXT,
  target_price INTEGER,
  memo TEXT,
  image_url TEXT,
  status TEXT NOT NULL DEFAULT 'considering',
  watch INTEGER NOT NULL DEFAULT 0,
  last_checked_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE offers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL REFERENCES products(id),
  store TEXT NOT NULL,
  price INTEGER NOT NULL,
  shipping INTEGER NOT NULL DEFAULT 0,
  points INTEGER NOT NULL DEFAULT 0,
  coupon INTEGER NOT NULL DEFAULT 0,
  url TEXT,
  note TEXT,
  in_stock INTEGER NOT NULL DEFAULT 1,
  checked_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE findings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL REFERENCES products(id),
  title TEXT NOT NULL,
  url TEXT,
  source TEXT,
  snippet TEXT,
  store TEXT,
  price INTEGER,
  points_note TEXT,
  found_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE price_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL REFERENCES products(id),
  best_effective_price INTEGER,
  best_store TEXT,
  recorded_date TEXT NOT NULL,
  recorded_at INTEGER NOT NULL
);
