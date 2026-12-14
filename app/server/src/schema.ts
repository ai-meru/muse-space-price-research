import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const products = sqliteTable("products", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  category: text("category").notNull().default("その他"),
  brand: text("brand"),
  janCode: text("jan_code"),
  modelNumbers: text("model_numbers"),
  manufacturerCodes: text("manufacturer_codes"),
  targetPrice: integer("target_price"),
  memo: text("memo"),
  imageUrl: text("image_url"),
  // ステータスは2種類だけ：アクティブ（今監視している／これから監視する）／アーカイブ（監視を終えて情報を保管）
  status: text("status", { enum: ["active", "archived"] })
    .notNull()
    .default("active"),
  searchNew: integer("search_new", { mode: "boolean" }).notNull().default(true),
  searchUsed: integer("search_used", { mode: "boolean" }).notNull().default(false),
  // オークション／フリマ調査（定額出品のみ対象。入札形式は対象外）
  searchMarketplace: integer("search_marketplace", { mode: "boolean" }).notNull().default(false),
  kakakuUrl: text("kakaku_url"),
  watch: integer("watch", { mode: "boolean" }).notNull().default(false),
  watchIntervalMinutes: integer("watch_interval_minutes").notNull().default(1440),
  notifyEnabled: integer("notify_enabled", { mode: "boolean" }).notNull().default(true),
  notifyOnTarget: integer("notify_on_target", { mode: "boolean" }).notNull().default(true),
  notifyOnPriceDrop: integer("notify_on_price_drop", { mode: "boolean" }).notNull().default(true),
  notifyDropAmount: integer("notify_drop_amount"),
  notifyDropPercent: integer("notify_drop_percent"),
  lastCandidatePrice: integer("last_candidate_price"),
  lastNotifiedPrice: integer("last_notified_price"),
  lastCheckedAt: integer("last_checked_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const offers = sqliteTable("offers", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  productId: integer("product_id")
    .notNull()
    .references(() => products.id),
  store: text("store").notNull(),
  price: integer("price").notNull(),
  shipping: integer("shipping").notNull().default(0),
  points: integer("points").notNull().default(0),
  coupon: integer("coupon").notNull().default(0),
  url: text("url"),
  note: text("note"),
  condition: text("condition", { enum: ["new", "used"] }).notNull().default("new"),
  // オークション／フリマ由来の出品かどうか。フリマ由来の出品（定額・入札とも）は
  // 状態情報で新品と判断できる根拠があるものだけ condition="new" とし、それ以外は
  // すべて "used" とする（「フリマ状態不明」の区分は廃止。2026-11-21 ユーザー指定）。
  // 由来はこのフラグで保持し、UIでは出品元バッジで示す。
  isMarketplace: integer("is_marketplace", { mode: "boolean" }).notNull().default(false),
  // 入札形式の出品かどうか（定額／入札は区分ではなく出品ごとの属性）。
  // 入札価格は最安の数字には含めず、詳細表示のみに使う。定額出品は false。
  isBid: integer("is_bid", { mode: "boolean" }).notNull().default(false),
  source: text("source").notNull().default("manual"),
  inStock: integer("in_stock", { mode: "boolean" }).notNull().default(true),
  // 入札出品の終了日時。入札価格は終了まで変動するため一緒に表示する
  endsAt: integer("ends_at", { mode: "timestamp_ms" }),
  checkedAt: integer("checked_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const findings = sqliteTable("findings", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  productId: integer("product_id")
    .notNull()
    .references(() => products.id),
  title: text("title").notNull(),
  url: text("url"),
  source: text("source"),
  snippet: text("snippet"),
  store: text("store"),
  price: integer("price"),
  condition: text("condition", { enum: ["new", "used", "unknown"] }).notNull().default("unknown"),
  // オークション／フリマ由来の出品かどうか（offers と同じ意味。フリマ由来の出品は
  // 新品の根拠があるものだけ "new"、それ以外はすべて "used" になり、由来はこの
  // フラグと出品元バッジで示す）
  isMarketplace: integer("is_marketplace", { mode: "boolean" }).notNull().default(false),
  // 入札形式の出品かどうか（offers と同じ意味。入札価格は最安の数字に含めない）
  isBid: integer("is_bid", { mode: "boolean" }).notNull().default(false),
  pointsNote: text("points_note"),
  // 入札出品の終了日時（ヤフオク検索JSONの endTime から取得）
  endsAt: integer("ends_at", { mode: "timestamp_ms" }),
  foundAt: integer("found_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const notifications = sqliteTable("notifications", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  productId: integer("product_id")
    .notNull()
    .references(() => products.id),
  type: text("type", { enum: ["target_reached", "price_drop", "in_stock", "page_changed"] }).notNull(),
  title: text("title").notNull(),
  message: text("message").notNull(),
  price: integer("price"),
  previousPrice: integer("previous_price"),
  store: text("store"),
  pageWatchId: integer("page_watch_id"),
  isRead: integer("is_read", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const pageWatches = sqliteTable("page_watches", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  productId: integer("product_id")
    .notNull()
    .references(() => products.id),
  label: text("label").notNull(),
  url: text("url").notNull(),
  includeKeywords: text("include_keywords"),
  excludeKeywords: text("exclude_keywords"),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  intervalMinutes: integer("interval_minutes").notNull().default(30),
  notifyEnabled: integer("notify_enabled", { mode: "boolean" }).notNull().default(true),
  notifyOnInStock: integer("notify_on_in_stock", { mode: "boolean" }).notNull().default(true),
  notifyOnAnyChange: integer("notify_on_any_change", { mode: "boolean" }).notNull().default(false),
  autoFocus: integer("auto_focus", { mode: "boolean" }).notNull().default(true),
  focusHash: text("focus_hash"),
  focusSnippet: text("focus_snippet"),
  focusLabel: text("focus_label"),
  lastScreenshotKey: text("last_screenshot_key"),
  lastHash: text("last_hash"),
  lastTextSnippet: text("last_text_snippet"),
  lastStatus: text("last_status", {
    enum: ["unknown", "in_stock", "out_of_stock", "changed", "error"],
  })
    .notNull()
    .default("unknown"),
  lastMatchedKeywords: text("last_matched_keywords"),
  lastError: text("last_error"),
  lastCheckedAt: integer("last_checked_at", { mode: "timestamp_ms" }),
  lastChangedAt: integer("last_changed_at", { mode: "timestamp_ms" }),
  lastNotifiedHash: text("last_notified_hash"),
  lastNotifiedStatus: text("last_notified_status"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const pageWatchChecks = sqliteTable("page_watch_checks", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  pageWatchId: integer("page_watch_id")
    .notNull()
    .references(() => pageWatches.id),
  status: text("status").notNull(),
  hash: text("hash"),
  snippet: text("snippet"),
  focusSnippet: text("focus_snippet"),
  prevFocusSnippet: text("prev_focus_snippet"),
  diffAdded: text("diff_added"),
  diffRemoved: text("diff_removed"),
  screenshotKey: text("screenshot_key"),
  matchedKeywords: text("matched_keywords"),
  error: text("error"),
  checkedAt: integer("checked_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// スペース全体の設定（キー・バリュー）。現在は利用者のタイムゾーン（IANA名、
// キー "user_timezone"）だけを保存する。未保存の場合はサーバー側で実行環境の
// タイムゾーンにフォールバックする（actions.ts の environmentTimeZone を参照）。
export const appSettings = sqliteTable("app_settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const priceHistory = sqliteTable("price_history", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  productId: integer("product_id")
    .notNull()
    .references(() => products.id),
  bestEffectivePrice: integer("best_effective_price"),
  bestStore: text("best_store"),
  // 新品／中古を分けた最安（混ぜた最安と区別して推移も区分別に表示するため）
  bestNewEffectivePrice: integer("best_new_effective_price"),
  bestNewStore: text("best_new_store"),
  bestUsedEffectivePrice: integer("best_used_effective_price"),
  bestUsedStore: text("best_used_store"),
  // 旧「フリマ状態不明」区分の最安（過去の記録の互換用に残す。区分自体は廃止したため
  // 新しい記録では記録しない）
  bestMarketplaceEffectivePrice: integer("best_marketplace_effective_price"),
  bestMarketplaceStore: text("best_marketplace_store"),
  // 旧「オークション（入札）」区分の最安（過去の記録の互換用に残す。
  // 入札価格は現在の表示のみとする方針のため、新しい記録では記録しない）
  bestAuctionEffectivePrice: integer("best_auction_effective_price"),
  bestAuctionStore: text("best_auction_store"),
  recordedDate: text("recorded_date").notNull(),
  recordedAt: integer("recorded_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
