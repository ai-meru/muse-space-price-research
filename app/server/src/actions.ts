import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { asc, desc, eq } from "drizzle-orm";
import * as schema from "./schema";

// ---------- helpers ----------

function effective(o: { price: number; shipping: number; points: number; coupon: number }) {
  return o.price + o.shipping - o.coupon - o.points;
}

function extractPriceYen(text: string): number | null {
  if (!text) return null;
  // Look for yen patterns: ￥12,345 / ¥12,345 / 12,345円 / 価格： 187,830
  const patterns = [
    /[￥¥]\s*([\d,]{3,})/g,
    /([\d,]{4,})\s*円/g,
    /価格[^0-9]{0,6}([\d,]{4,})/g,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const raw = m[1];
      if (!raw) continue;
      const v = parseInt(raw.replace(/,/g, ""), 10);
      if (Number.isFinite(v) && v >= 100 && v <= 100_000_000) return v;
    }
  }
  return null;
}

function extractPointsNote(text: string): string | null {
  if (!text) return null;
  const m = text.match(/([\d,]+\s*(?:ポイント|pt|ゴールドポイント)[^\n。]{0,30})/);
  return m?.[1]?.trim() ?? null;
}

// ---------- 新品／中古の区分と価格.com価格取込 ----------
// 調査対象は商品ごとに新品を調べる（searchNew）／中古を調べる（searchUsed）／
// オークション・フリマを含める（searchMarketplace）をON/OFFできる。
// findings.condition と offers.condition に保存する区分は新品／中古だけ。定額か入札かは
// 区分にせず、出品ごとの属性（is_bid）として保持する（2026-11-21 ユーザー指定）。
// オークション／フリマの出品（ヤフオクの即決価格つき出品・入札のみの出品、
// Yahoo!フリマ・メルカリ・ラクマ等の定額出品）は、出品の状態情報（ヤフオク検索データの
// itemCondition、商品説明・タイトル等）で新品と判断できる根拠があるものだけを新品とし、
// 状態情報がない／判別できないものはすべて中古とする（2026-11-21 ユーザー指定：
// 新品と判断できないものは全て中古判定。「フリマ状態不明」の区分は廃止）。
// 由来がオークション／フリマであることは is_marketplace フラグで保持し、UIでは
// 出品元バッジで示す。
// 「最安の表示」は新品・中古のチェック（既定は両方、最後の1つは外せない）と、
// オークション／フリマ由来の出品を含めるかの切替（自由にON/OFF可。OFFなら店舗価格
// リストと最安計算から除く）からなる。
// 最安の数字は定額出品だけから計算する。入札価格は最安ボックスの詳細に表示するだけ
// （定額出品が1件もない場合だけ、入札であることを明記して数字として表示する）。
// 入札価格は終了まで変動するため、終了日時（findings.ends_at／offers.ends_at）も
// 一緒に保存・表示する。価格推移は新品／中古ごとに記録し、入札価格は記録しない
// （現在の表示のみ）。
export type PriceCondition = "new" | "used";
// 検索バケットの対象区分（"marketplace" はフリマ／オークション出品を探す検索バケットの
// 名前であり、保存する表示区分ではない。保存時は新品／中古に振り分ける）
export type SearchBucketCondition = PriceCondition | "marketplace";

// ---------- オークション／フリマ：汎用Web検索では定額出品のみ対象 ----------
// ユーザー指定：オークション/フリマも調査対象にするが、汎用Web検索では入札ではなく定額出品のみ対象。
// （入札のみの出品は、ヤフオク検索ページの直接取得でのみ入札出品として収集する）
// メルカリ／ラクマ／PayPayフリマ／Yahoo!フリマは仕組み自体が定額（購入価格が固定）なので、
// そのドメインの出品は定額として扱う。ヤフオク（auctions.yahoo.co.jp）は入札形式が混ざるため、
// 「即決価格」等の定額で買える根拠がある出品だけを対象にし、入札のみの出品は除外する。
// それ以外のサイトでも、入札中・入札件数・現在価格（競り）などの入札シグナルだけがあり
// 定額の根拠が無いものは対象にしない。
export const FIXED_PRICE_MARKETPLACE_HOSTS = [
  "mercari.com",
  "fril.jp", // ラクマ（旧フリル）
  "paypayfleamarket.yahoo.co.jp", // PayPayフリマ
  "fleamarket.yahoo.co.jp", // Yahoo!フリマ
  "karrotmarket.com", // カロット（定額フリマ）
  "jmty.jp", // ジモティー（定額の地元掲示板）
] as const;
export const AUCTION_HOSTS = ["auctions.yahoo.co.jp"] as const;

export function hostMatches(host: string, list: readonly string[]): boolean {
  return list.some((h) => host === h || host.endsWith(`.${h}`));
}

export function isMarketplaceUrl(rawUrl: string | null | undefined): boolean {
  const host = hostOf(rawUrl);
  if (!host) return false;
  return hostMatches(host, FIXED_PRICE_MARKETPLACE_HOSTS) || hostMatches(host, AUCTION_HOSTS) || host.includes("mercari") || host.includes("rakuma");
}

export type ListingFormat = "fixed_price" | "auction_bid" | "unknown";

// テキストとURLから出品形式（定額か入札か）を判定する。
// fixed_price と言える根拠がある場合だけ定額として扱い、入札シグナルが強いものは auction_bid に倒す。
export function detectListingFormat(text: string, rawUrl: string | null | undefined): ListingFormat {
  const host = hostOf(rawUrl);
  const t = text ?? "";
  const hasFixedEvidence = /即決価格|即決|定額|固定価格|一口価格|今すぐ落札|購入手続き|カートに入れる/.test(t);
  const hasBidEvidence = /入札件数|入札中|入札する|最高入札|現在価格|オークション終了まで|残り時間.*入札|bid/i.test(t);
  // 仕組み自体が定額のフリマ（メルカリ等）は、入札という仕組みが無いので定額として扱う
  if (host && hostMatches(host, FIXED_PRICE_MARKETPLACE_HOSTS)) return "fixed_price";
  if (host && hostMatches(host, AUCTION_HOSTS)) {
    // ヤフオクは即決価格がある出品だけが定額で買える。入札のみは対象外。
    if (hasFixedEvidence) return "fixed_price";
    return "auction_bid";
  }
  if (hasFixedEvidence && !hasBidEvidence) return "fixed_price";
  if (hasBidEvidence && !hasFixedEvidence) return "auction_bid";
  if (hasFixedEvidence && hasBidEvidence) return "fixed_price"; // 即決つきオークションは定額（即決価格）で買えるため対象
  return "unknown";
}

// 売り切れ（購入できない）出品かどうか。フリマは売り切れ出品が検索に大量に混ざるため、
// タイトルに明示があるものは候補にしない。
export function isSoldOutListing(title: string): boolean {
  return /売り切れ|売切れ|SOLD\s*OUT|sold\s*out|購入済み|販売終了/i.test(title ?? "");
}

// 検索結果一覧ページ（複数商品が並ぶページ）かどうか。一覧ページは単一の出品ではなく、
// 抜粋に含まれる価格がどの出品のものか特定できないため、価格候補にはしない。
// 実測（2026-11-21）：ラクマ（fril.jp）の結果はほぼ /s?query=… の一覧ページで、
// SOLD OUT含む複数出品の価格が混在していた。メルカリの個別出品（jp.mercari.com/item/…）や
// PayPayフリマの個別出品（/item/…）は商品によっては検索結果に現れる。
export function isListingListPage(rawUrl: string | null | undefined): boolean {
  if (!rawUrl) return false;
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return false;
  }
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  const path = u.pathname;
  if (host === "fril.jp" || host.endsWith(".fril.jp")) return !/^\/item\//.test(path);
  if (host.includes("mercari")) return !/^\/item\//.test(path);
  if (host === "paypayfleamarket.yahoo.co.jp" || host === "fleamarket.yahoo.co.jp") return !/^\/item\//.test(path);
  if (host === "auctions.yahoo.co.jp") return !/^\/jp\/auction\//.test(path) && !/^\/auction\//.test(path);
  return false;
}

// 商品名から検索向けの短縮名を作る（「Mac mini（M4・16GBメモリ・256GB SSD）」→「Mac mini M4 16GB 256GB SSD」）。
// 括弧や日本語の仕様表記で検索が弱くなる場合の補助クエリに使う。
export function compactNameForSearch(name: string): string {
  const tokens = (name.match(/[A-Za-z][A-Za-z0-9]*|[0-9]+[A-Za-z]+/g) ?? []).filter((t) => t.length >= 2);
  return [...new Set(tokens)].slice(0, 6).join(" ");
}

// テキストから新品／中古を判定する。新品と中古の両方が出る場合は断定しない（null）。
export function detectConditionFromText(text: string): PriceCondition | null {
  if (!text) return null;
  // 英語の "used" は説明文にも頻出するため単独では根拠にしない（中古表記・ユーズド等を根拠にする）
  const hasUsed = /中古|ユーズド|リユース|セカンドハンド/.test(text);
  const hasNew = /新品|未使用品|未開封品/.test(text);
  if (hasUsed && !hasNew) return "used";
  if (hasNew && !hasUsed) return "new";
  return null;
}

// 中古ショップ（じゃんぱら／イオシス／ハードオフ／ソフマップ中古／ブックオフ等）の販売ページである根拠。
// 中古ショップの「未使用品」は新品流通ではなく中古区分として扱う（店舗自体が中古販売店のため）。
export function hasUsedShopEvidence(text: string): boolean {
  return /janpara|じゃんぱら|iosys|イオシス|hardoff|ハードオフ|sofmap|ソフマップ|bookoff|ブックオフ|中古ショップ|中古販売|リユースショップ/.test(text ?? "");
}

// ---------- ヤフオクの検索から判別（ヤフオク検索ページ1か所の取得→フリマ／ヤフオクに振り分け） ----------
// 汎用Web検索ではメルカリ等の個別出品が索引に現れにくい問題への対応として、
// Yahoo系は「ヤフオクとYahoo!フリマを別々に検索」するのではなく、ヤフオクの検索
// ページ1か所（auctions.yahoo.co.jp/search/search?p=…）だけを直接取得し、
// 埋め込みJSON（pageData相当の listing items）を決定的にパースする方式を実装した
// （2026-11-21 実測で検証済み：同ページのHTMLに auctionId/title/price/buyNowPrice/
// bidCount/isFleamarketItem を含む出品JSONが埋め込まれている）。返ってきた結果には
// ヤフオク出品とYahoo!フリマ出品が混ざっているため、取得後に振り分ける。
// 候補メモの表記もこの実態に合わせ、短い表記「ヤフオクの検索から判別」に統一し
// （ユーザー指定 2026-11-21）、サイト別に個別検索しているかのような表記は使わない。
// z始まりのID／isFleamarketItem の出品は Yahoo!フリマ（旧PayPayフリマ）の定額出品で、
// 価格はそのまま購入価格。それ以外はヤフオク出品で、buyNowPrice（即決価格）がある
// 出品は定額出品として即決価格で出す。即決価格が無い入札のみの出品は、入札出品
// （is_bid=true）として現在の入札価格（price）で出し、終了日時（endTime）も一緒に
// 保存する（定額／入札は区分ではなく出品の属性。ユーザー指定 2026-11-21）。
// 定額・入札どちらの出品も、出品の状態（検索JSONの itemCondition を第一の根拠に、
// 無ければタイトル）から新品／中古を判別して新品／中古の表示区分で保存する
// （is_marketplace=true でフリマ由来を保持）。新品と判断できる根拠があるものだけ
// 新品とし、状態情報がない／判別できないものはすべて中古とする
// （2026-11-21 ユーザー指定。「フリマ状態不明」の区分は廃止）。
// メルカリ／ラクマ（fril.jp）は検索ページを取得しても出品データが含まれない
// （JS描画＋ボット対策で空シェルが返る）ことを実測で確認したため、個別取得は行わず
// 従来の汎用Web検索クエリでカバーする。じゃんぱら／イオシス等の自社ECも直接取得が
// 403／セッション必須で弾かれることを実測したため、中古バケットで店舗名を入れた
// 個別クエリ（店舗ごとに検索）を投げ、店舗ドメイン・店舗名を中古の根拠として扱う。
export type YahooListingItem = {
  id: string;
  title: string;
  price: number | null;
  buyNowPrice: number | null;
  bidCount: number;
  isFleamarket: boolean;
  // 出品の状態（ヤフオク検索データの itemCondition。実測 2026-11-21： "NEW" / "USED10" /
  // "USED20" / "USED40" / "USED60" / "USED80" 等）。定額出品の新品／中古判別の第一の根拠。
  itemCondition: string | null;
  // オークション終了日時（ISO文字列）。入札価格は終了まで変動するため入札出品で一緒に表示する
  endTime: string | null;
};

// ヤフオク検索データの itemCondition から新品／中古を判別する。
// NEW系は新品、USED系（USED10〜USED80等）は中古。それ以外・欠落は判別不能（null）。
export function conditionFromYahooItemCondition(raw: string | null | undefined): "new" | "used" | null {
  if (!raw) return null;
  const v = raw.trim().toUpperCase();
  if (v.startsWith("NEW")) return "new";
  if (v.startsWith("USED")) return "used";
  return null;
}

export function parseYahooSearchItems(html: string): YahooListingItem[] {
  const m = html.match(/"listing":\{"isFetching":false,"items":(\[[\s\S]*?\]),"total/);
  if (!m || !m[1]) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(m[1]);
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const out: YahooListingItem[] = [];
  for (const it of raw as Record<string, unknown>[]) {
    const id = typeof it.auctionId === "string" ? it.auctionId : null;
    const title = typeof it.title === "string" ? it.title : null;
    if (!id || !title) continue;
    const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : null);
    const seller = (it.seller ?? null) as { type?: unknown } | null;
    const isFleamarket = it.isFleamarketItem === true || id.startsWith("z") || seller?.type === "FLEAMARKET";
    out.push({
      id,
      title,
      price: num(it.price),
      buyNowPrice: num(it.buyNowPrice),
      bidCount: typeof it.bidCount === "number" ? it.bidCount : 0,
      isFleamarket,
      itemCondition: typeof it.itemCondition === "string" && it.itemCondition ? it.itemCondition : null,
      endTime: typeof it.endTime === "string" && it.endTime ? it.endTime : null,
    });
    if (out.length >= 50) break;
  }
  return out;
}

export function yahooItemUrl(item: YahooListingItem): string {
  return item.isFleamarket
    ? `https://paypayfleamarket.yahoo.co.jp/item/${item.id}`
    : `https://auctions.yahoo.co.jp/jp/auction/${item.id}`;
}

async function fetchYahooSearchItems(keyword: string): Promise<YahooListingItem[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await fetch(`https://auctions.yahoo.co.jp/search/search?p=${encodeURIComponent(keyword)}`, {
      signal: controller.signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml",
        "Accept-Language": "ja,en;q=0.8",
      },
      redirect: "follow",
    });
    if (!res.ok) return [];
    return parseYahooSearchItems(await res.text());
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export function normalizeKakakuUrl(raw: string | null | undefined): string | null {
  if (!raw || !raw.trim()) return null;
  const m = raw.trim().match(/kakaku\.com\/item\/(K\d+|\d+)/i);
  if (!m || !m[1]) throw new Error("価格.comのURLは https://kakaku.com/item/K000… の形式で入力してください");
  return `https://kakaku.com/item/${m[1].toUpperCase()}/`;
}

export function extractKakakuUrlFromUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const m = raw.match(/kakaku\.com\/item\/(K\d+|\d+)/i);
  return m && m[1] ? `https://kakaku.com/item/${m[1].toUpperCase()}/` : null;
}

export type KakakuShopPrice = {
  store: string;
  price: number;
  shipping: number | null;
  shippingText: string | null;
  stockText: string | null;
  inStock: boolean;
  points: number | null;
  url: string | null;
};

// 価格.comの掲載ページ（Shift_JIS）を店舗ごとの価格情報に分解する。
// 取り込むのは価格情報だけ（店舗名・価格・送料・在庫/発送目安・ポイント・店舗の商品ページへのリンク）。
// 商品の説明文などの商品情報そのものは取り込まない。
export function parseKakakuShopPrices(html: string): KakakuShopPrice[] {
  const blocks = html.split(/<li class="p-priceList_item[\s"]/);
  const byStore = new Map<string, KakakuShopPrice>();
  for (const block of blocks.slice(1)) {
    const priceM = block.match(/p-priceList_price">\s*([\d,]+)/);
    // 店舗名は <h3> 形式と、アイコン画像の後ろのテキスト形式の2通りがある
    const shopM = block.match(/p-priceList_shopName[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!priceM || !shopM || !priceM[1] || !shopM[1] || !shopM[2]) continue;
    const price = parseInt(priceM[1].replace(/,/g, ""), 10);
    if (!Number.isFinite(price) || price < 100) continue;
    const h3M = shopM[2].match(/<h3>([^<]+)<\/h3>/);
    const store = (h3M && h3M[1] ? h3M[1] : shopM[2].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
    if (!store) continue;
    const carriageM = block.match(/p-priceList_data-carriage">[\s\S]*?<p class="p-priceList_txt">([^<]+)<\/p>/);
    const shippingText = carriageM?.[1]?.trim() ?? null;
    let shipping: number | null = null;
    if (shippingText) {
      if (/無料/.test(shippingText)) shipping = 0;
      else {
        const sm = shippingText.match(/([\d,]+)\s*円/);
        if (sm && sm[1]) shipping = parseInt(sm[1].replace(/,/g, ""), 10);
      }
    }
    const deliveryM = block.match(/p-priceList_data-promptDelivery">[\s\S]*?<p class="p-priceList_txt">([^<]+)<\/p>/);
    const stockText = deliveryM?.[1]?.trim() ?? null;
    // 価格.comの在庫欄は「在庫あり」か発送目安（○営業日以内）が入ることが多く、
    // どちらも注文可能な掲載として扱う。「問合せ」は確認が必要だが掲載自体は注文可のため在庫あり側にする。
    const inStock = stockText ? !/在庫なし|売り切れ|品切れ|販売終了/.test(stockText) : true;
    const pointM = block.match(/p-priceList_point">\s*([\d,]+)/) ?? block.match(/([\d,]+)\s*円相当/);
    const points = pointM && pointM[1] ? parseInt(pointM[1].replace(/,/g, ""), 10) : null;
    // 店舗の商品ページへのリンク：価格.comフォワーダの Url パラメータが店舗ページそのもの。
    // 取れなければ価格.com上のショップページをリンクにする。
    let url: string | null = shopM[1] ?? null;
    const fwdM = block.match(/c\.kakaku\.com\/forwarder\/forward\.aspx\?[^"']+/);
    if (fwdM) {
      try {
        const rawFwd = fwdM[0].replace(/&amp;/g, "&");
        const fwd = new URL(rawFwd.startsWith("http") ? rawFwd : `https://${rawFwd}`);
        const direct = fwd.searchParams.get("Url");
        if (direct && /^https?:\/\//.test(direct)) url = direct;
      } catch { /* フォワーダが読めなければショップページを使う */ }
    }
    const entry: KakakuShopPrice = { store, price, shipping, shippingText, stockText, inStock, points, url };
    const prev = byStore.get(store);
    if (!prev || price < prev.price) byStore.set(store, entry);
  }
  return [...byStore.values()].sort((a, b) => a.price - b.price);
}

async function fetchKakakuHtml(url: string): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml",
        "Accept-Language": "ja,en;q=0.8",
      },
      redirect: "follow",
    });
    if (!res.ok) throw new Error(`価格.comの取得に失敗しました（HTTP ${res.status}）`);
    const buf = await res.arrayBuffer();
    // 価格.comは Shift_JIS。UTF-8で読むと店舗名が文字化けするため明示的にデコードする。
    try {
      return new TextDecoder("shift_jis").decode(buf);
    } catch {
      return new TextDecoder("utf-8").decode(buf);
    }
  } finally {
    clearTimeout(timer);
  }
}

// ---------- 利用者のタイムゾーン ----------
// 日付境界（価格推移の日次スナップショットの「今日」）は、利用者のタイムゾーンで
// 決める。タイムゾーンはスペース内の設定（app_settings の "user_timezone"、
// IANA名）に保存し、setUserTimezone アクションで設定・変更する。
// 設定が未保存の場合のフォールバックは、固定のタイムゾーン名ではなく実行環境の
// タイムゾーン（environmentTimeZone）を使う。環境タイムゾーンが取得できない・
// 不正な場合の最終手段としてのみ UTC を使う。
// 運用では保存値を必ず設定する前提で、通常は保存値が使われる。
export const USER_TIMEZONE_SETTING_KEY = "user_timezone";

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// 実行環境のタイムゾーン（IANA名）を返す。取得できない・不正な場合は
// 最終手段として "UTC" を返す。
export function environmentTimeZone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz && isValidTimeZone(tz)) return tz;
  } catch {
    // 取得に失敗したら UTC に落とす
  }
  return "UTC";
}

// 保存済みの利用者タイムゾーン（IANA名）を返す。未保存・不正値の場合は
// フォールバックとして実行環境のタイムゾーンを返す。
async function loadUserTimeZone(ctx: Ctx): Promise<string> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.appSettings)
    .where(eq(schema.appSettings.key, USER_TIMEZONE_SETTING_KEY));
  const saved = rows[0]?.value?.trim();
  if (saved && isValidTimeZone(saved)) return saved;
  // フォールバック：利用者タイムゾーンが未保存（または不正）の場合だけ
  // 実行環境のタイムゾーンを使う
  return environmentTimeZone();
}

function todayKey(timeZone: string, d = new Date()): string {
  // 利用者のタイムゾーンでの日付キー（YYYY-MM-DD）
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return fmt.format(d); // YYYY-MM-DD
}

export const WATCH_INTERVAL_MINUTES = [10, 30, 60, 180, 360, 720, 1440, 4320, 10080] as const;

// 監視の間隔選択肢には「無効」を表す 0 を含める（0 = 監視しない）。
// DBには保存しない番兵値で、価格調査では products.watch=false、
// 入荷チェックでは page_watches.enabled=false に変換する。
export function isIntervalOrDisabled(v: number): boolean {
  return v === 0 || (WATCH_INTERVAL_MINUTES as readonly number[]).includes(v);
}

export function assertHttpUrl(raw: string): void {
  try {
    const u = new URL(raw);
    if (!/^https?:$/.test(u.protocol)) throw new Error("URLは http:// または https:// で始めてください");
  } catch (e) {
    if (e instanceof Error && e.message.includes("http")) throw e;
    throw new Error("URLの形式が正しくありません");
  }
}

export function defaultStockLabel(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./, "") || "入荷チェック";
  } catch {
    return "入荷チェック";
  }
}

// ---------- 商品コード・型番（JAN／モデル番号／メーカー型番） ----------
// 検索精度を上げるための識別子。JANは数字のみに正規化し、チェックディジットも検証する。
// 型番・メーカー型番はカンマ区切りで複数保持し、検索クエリと照合に使う。
// 区切りはカンマだけ：スラッシュは型番の一部として扱う（例：Apple型番「MU9D3J/A」は1つの型番。
// スラッシュで分割すると「MU9D3J」と「A」に壊れてしまうため、区切り文字にしない）。

export function normalizeJan(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const digits = raw.replace(/[^\d]/g, "");
  if (digits.length !== 8 && digits.length !== 13) return null;
  return digits;
}

export function isValidJan(raw: string | null | undefined): boolean {
  const digits = normalizeJan(raw);
  if (!digits) return false;
  // JAN/GTIN チェックディジット検証（右端がチェックディジット）
  let sum = 0;
  const body = digits.slice(0, -1);
  // 右から数えて奇数位置×3、偶数位置×1（GTIN方式）
  for (let i = 0; i < body.length; i++) {
    const d = Number(body[body.length - 1 - i]);
    sum += i % 2 === 0 ? d * 3 : d;
  }
  const check = (10 - (sum % 10)) % 10;
  return check === Number(digits[digits.length - 1]);
}

export function assertJanIfPresent(raw: string | null | undefined): string | null {
  if (raw == null || !String(raw).trim()) return null;
  const digits = String(raw).replace(/[^\d]/g, "");
  if (digits.length !== 8 && digits.length !== 13) {
    throw new Error("JANコードは8桁または13桁の数字で入力してください");
  }
  if (!isValidJan(digits)) {
    throw new Error("JANコードのチェックディジットが合いません。コードを確認してください");
  }
  return digits;
}

export function splitCodes(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  // 区切りはカンマ（半角・全角・読点）だけ。スラッシュ／セミコロン／改行では分割しない
  // （「MU9D3J/A」のような型番を壊さないため）。
  for (const part of raw.split(/[,、，]/)) {
    const t = part.trim();
    if (!t) continue;
    const key = t.toLowerCase().replace(/\s+/g, " ").trim();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
    if (out.length >= 12) break;
  }
  return out;
}

export function normalizeCodeList(raw: string | null | undefined): string | null {
  const parts = splitCodes(raw);
  return parts.length ? parts.join(", ") : null;
}

// 検索結果のテキストに識別子が含まれるか（空白・ハイフン違いを吸収して照合）
export function textContainsCode(text: string, code: string): boolean {
  const norm = (s: string) => s.toLowerCase().replace(/[\s\-_/]/g, "");
  const nt = norm(text);
  const nc = norm(code);
  return nc.length >= 3 && nt.includes(nc);
}

export function extractJanFromText(text: string): string | null {
  const candidates = (text.match(/\b\d{13}\b|\b\d{8}\b/g) ?? []).filter((c) => isValidJan(c));
  if (!candidates.length) return null;
  // 日本のJAN（45／49で始まる）を優先する。海外版EANが混ざると日本の店舗検索で外れるため。
  const jp = candidates.find((c) => c.startsWith("45") || c.startsWith("49"));
  return jp ?? candidates[0] ?? null;
}

function isDue(
  p: { lastCheckedAt: Date | null; watchIntervalMinutes: number },
  now = new Date(),
): boolean {
  if (!p.lastCheckedAt) return true;
  return now.getTime() - p.lastCheckedAt.getTime() >= p.watchIntervalMinutes * 60_000;
}

export const DEFAULT_IN_STOCK_KEYWORDS = [
  "在庫あり",
  "在庫有り",
  "カートに入れる",
  "カートに追加",
  "購入する",
  "今すぐ買う",
  "今すぐ購入",
  "残りわずか",
  "入荷しました",
  "再入荷しました",
  "販売中",
  "在庫：あり",
  "在庫あり ",
] as const;

export const DEFAULT_OUT_OF_STOCK_KEYWORDS = [
  "在庫なし",
  "在庫切れ",
  "在庫がありません",
  "売り切れ",
  "品切れ",
  "入荷待ち",
  "再入荷通知",
  "販売終了",
  "一時的に在庫切れ",
  "現在在庫切れ",
  "入荷未定",
  "在庫はありません",
  "売切れ",
  "SOLD OUT",
  "Out of Stock",
] as const;

function splitKeywords(raw: string | null | undefined, fallback: readonly string[]): string[] {
  if (!raw || !raw.trim()) return [...fallback];
  const parts = raw
    .split(/[\n,、]/)
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.length ? parts : [...fallback];
}

function simpleHash(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0") + ":" + text.length;
}

function stripHtmlToText(html: string): string {
  let t = html;
  t = t.replace(/<script[\s\S]*?<\/script>/gi, " ");
  t = t.replace(/<style[\s\S]*?<\/style>/gi, " ");
  t = t.replace(/<noscript[\s\S]*?<\/noscript>/gi, " ");
  // サイト共通のボイラープレート（ヘッダー／フッター／ナビ／サイドバー）は商品の購入エリアではない。
  // フッターの「購入する」等を在庫キーワードとして拾う誤判定を防ぐため、本文化の前に除去する。
  t = t.replace(/<footer\b[\s\S]*?<\/footer>/gi, " ");
  t = t.replace(/<header\b[\s\S]*?<\/header>/gi, " ");
  t = t.replace(/<nav\b[\s\S]*?<\/nav>/gi, " ");
  t = t.replace(/<aside\b[\s\S]*?<\/aside>/gi, " ");
  t = t.replace(/<!--[\s\S]*?-->/g, " ");
  t = t.replace(/<[^>]+>/g, " ");
  t = t
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&yen;/gi, "¥");
  t = t.replace(/\s+/g, " ").trim();
  return t.slice(0, 200000);
}

function snippetAround(text: string, keywords: string[], fallbackLen = 600): string {
  for (const kw of keywords) {
    const idx = text.indexOf(kw);
    if (idx >= 0) {
      const start = Math.max(0, idx - 120);
      const end = Math.min(text.length, idx + kw.length + 280);
      return (start > 0 ? "…" : "") + text.slice(start, end) + (end < text.length ? "…" : "");
    }
  }
  return text.slice(0, fallbackLen);
}

// ---------- 自動フォーカス（監視エリアの自動特定）・差分・スクリーンショット ----------

// ハッシュ比較用に、時刻・日付・カウントダウンなど毎回変わるノイズを除去する
function normalizeForHash(text: string): string {
  return text
    .replace(/\d{4}年\d{1,2}月\d{1,2}日/g, "日付")
    .replace(/\d{1,2}月\d{1,2}日/g, "日付")
    .replace(/\d{1,2}:\d{2}(:\d{2})?/g, "時刻")
    .replace(/あと\s*\d+\s*(時間|分|秒|日)/g, "残り時間")
    .replace(/\s+/g, " ")
    .trim();
}

// 本物の購入ボタンと言える強い購入キーワード。「購入する」は単体では弱い（後述）。
const STRONG_BUY_KEYWORDS = ["カートに入れる", "カートに追加", "今すぐ買う", "今すぐ購入"];

// 弱い在庫キーワード：ページのどこにでも現れうるため、これだけでは「在庫あり」と判定しない。
// 例：Apple Storeのページでは「製品購入後…」「購入する」がAppleCare+の説明や脚注にも現れ、
// 在庫切れ（構造化データ OutOfStock）のページでも一致してしまう（Mac mini誤判定の原因）。
// ユーザーがカスタムキーワードとして明示した場合は弱い扱いにしない。
const WEAK_IN_STOCK_KEYWORDS = ["購入する", "販売中"];

function isWeakInStockKeyword(kw: string, isCustom: boolean): boolean {
  if (isCustom) return false;
  return WEAK_IN_STOCK_KEYWORDS.includes(kw.trim());
}

// ---------- 構造化データ（JSON-LD等）の在庫情報 ----------
// schema.org の availability はページ自身が宣言する在庫状態で、本文キーワードより信頼できる。
// 例：Apple Store の商品ページは本文に「在庫切れ」と書かなくても
// JSON-LD に "availability": "http://schema.org/OutOfStock" を含む。
// そのため本文をテキスト化する前に生HTMLから抽出し、最優先で判定に使う。
type StructuredAvailability = { status: "in_stock" | "out_of_stock"; raw: string };

const AVAILABILITY_OUT_VALUES = new Set([
  "outofstock",
  "soldout",
  "discontinued",
  "out_of_stock",
  "sold_out",
]);
const AVAILABILITY_IN_VALUES = new Set([
  "instock",
  "limitedavailability",
  "instoreonly",
  "onlineonly",
  "preorder",
  "presale",
  "in_stock",
  "pre_sale",
  "pre_order",
]);

export function extractStructuredAvailability(html: string): StructuredAvailability | null {
  const candidates: string[] = [];
  const pushMatches = (re: RegExp, src: string) => {
    let m: RegExpExecArray | null;
    while ((m = re.exec(src)) !== null) {
      if (m[1]) candidates.push(m[1].trim());
      if (candidates.length >= 40) return;
    }
  };
  // JSON-LD ブロック内を優先的に探す
  const ldBlocks = html.match(/<script[^>]*type=["']application\/ld\+json["'][^>]*>[\s\S]*?<\/script>/gi) ?? [];
  for (const block of ldBlocks) {
    pushMatches(/["']availability["']\s*:\s*["']([^"']+)["']/gi, block);
  }
  // JSON-LD以外（埋め込みJSON・microdata）も拾う
  if (!candidates.length) {
    pushMatches(/["']availability["']\s*:\s*["']([^"']+)["']/gi, html);
  }
  pushMatches(/itemprop=["']availability["'][^>]*?(?:href|content)=["']([^"']+)["']/gi, html);
  pushMatches(/(?:href|content)=["']([^"']+)["'][^>]*?itemprop=["']availability["']/gi, html);

  let firstIn: string | null = null;
  for (const raw of candidates) {
    const tail = raw.split(/[/#]/).filter(Boolean).pop() ?? raw;
    const norm = tail.trim().toLowerCase().replace(/[\s-]+/g, "");
    const normSnake = tail.trim().toLowerCase().replace(/[\s-]+/g, "_");
    // 在庫切れ系が1つでもあれば在庫切れを優先する（在庫あり誤判定の再発防止）
    if (AVAILABILITY_OUT_VALUES.has(norm) || AVAILABILITY_OUT_VALUES.has(normSnake)) {
      return { status: "out_of_stock", raw };
    }
    if (!firstIn && (AVAILABILITY_IN_VALUES.has(norm) || AVAILABILITY_IN_VALUES.has(normSnake))) {
      firstIn = raw;
    }
  }
  return firstIn ? { status: "in_stock", raw: firstIn } : null;
}

// ページ本文から「価格・在庫・購入ボタン」が集まる範囲を自動で特定する。
// ユーザーがCSSセレクタ等を指定しなくてよいよう、アンカー（キーワード／価格表記）の
// 密度が最も高いウィンドウを監視エリアとして返す。
function extractFocus(
  text: string,
  inKws: string[],
  outKws: string[],
): { snippet: string; label: string; anchors: string[] } {
  type Anchor = { pos: number; weight: number; label: string };
  const anchors: Anchor[] = [];
  for (const kw of inKws) {
    let idx = text.indexOf(kw);
    let count = 0;
    while (idx >= 0 && count < 5) {
      // 「購入する」等の弱いキーワードは脚注・説明文にも頻出するため重みを下げ、
      // それだけで監視エリアが脚注側に引っ張られないようにする。在庫切れキーワードは重め。
      const w = STRONG_BUY_KEYWORDS.includes(kw) ? 4 : WEAK_IN_STOCK_KEYWORDS.includes(kw.trim()) ? 1 : 3;
      anchors.push({ pos: idx, weight: w, label: kw });
      idx = text.indexOf(kw, idx + kw.length);
      count++;
    }
  }
  for (const kw of outKws) {
    let idx = text.indexOf(kw);
    let count = 0;
    while (idx >= 0 && count < 5) {
      anchors.push({ pos: idx, weight: 4, label: kw });
      idx = text.indexOf(kw, idx + kw.length);
      count++;
    }
  }
  const priceRe = /[￥¥]\s*[\d,]{3,}|[\d,]{4,}\s*円/g;
  let m: RegExpExecArray | null;
  let pCount = 0;
  while ((m = priceRe.exec(text)) !== null && pCount < 40) {
    anchors.push({ pos: m.index, weight: 2, label: m[0].replace(/\s+/g, "") });
    pCount++;
  }
  if (anchors.length === 0) {
    return {
      snippet: text.slice(0, 1200),
      label: "価格・在庫の手がかりが見つからなかったため、ページ先頭を監視しています",
      anchors: [],
    };
  }
  anchors.sort((a, b) => a.pos - b.pos);
  const WINDOW = 900;
  let bestStart = anchors[0]!.pos;
  let bestScore = -1;
  for (const a of anchors) {
    let score = 0;
    for (const b of anchors) {
      if (b.pos >= a.pos - 200 && b.pos <= a.pos + WINDOW) score += b.weight;
    }
    if (score > bestScore) {
      bestScore = score;
      bestStart = a.pos;
    }
  }
  const start = Math.max(0, bestStart - 200);
  const end = Math.min(text.length, start + 1400);
  const snippet = (start > 0 ? "…" : "") + text.slice(start, end) + (end < text.length ? "…" : "");
  const inWindow = anchors.filter((a) => a.pos >= start && a.pos < end);
  const labels: string[] = [];
  for (const a of inWindow) {
    if (!labels.includes(a.label)) labels.push(a.label);
    if (labels.length >= 6) break;
  }
  return {
    snippet,
    label: `自動特定：${labels.join("／")} などの周辺を監視中`,
    anchors: labels,
  };
}

// 前回と今回のフォーカス抜粋の差分（追加された語句／消えた語句）を出す
function computeDiff(prev: string | null, curr: string): { added: string[]; removed: string[] } {
  if (!prev) return { added: [], removed: [] };
  const tokenize = (t: string): string[] =>
    (t.match(/[一-龥ぁ-んァ-ヶー]{2,}|[a-zA-Z][a-zA-Z0-9]{1,}|[￥¥]?\s?[\d,]{3,}\s?円?|[\d,]+\s*(?:ポイント|pt)/g) ?? [])
      .map((s) => s.replace(/\s+/g, ""))
      .filter((s) => s.length >= 2);
  const prevSet = new Set(tokenize(prev));
  const currTokens = tokenize(curr);
  const currSet = new Set(currTokens);
  const added: string[] = [];
  for (const t of currTokens) {
    if (!prevSet.has(t) && !added.includes(t)) added.push(t);
    if (added.length >= 24) break;
  }
  const removed: string[] = [];
  for (const t of prevSet) {
    if (!currSet.has(t) && !removed.includes(t)) removed.push(t);
    if (removed.length >= 24) break;
  }
  return { added, removed };
}

// 外部スクリーンショットサービス（thum.io）からページの見た目を取得し、
// 自分のストレージにコピーして返す。失敗してもチェック自体は止めない。
async function fetchScreenshot(
  ctx: Ctx,
  watchId: number,
  url: string,
): Promise<string | null> {
  try {
    const serviceUrl = `https://image.thum.io/get/width/1000/wait/3/${url}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25000);
    try {
      const res = await fetch(serviceUrl, { signal: controller.signal, redirect: "follow" });
      if (!res.ok) return null;
      const ct = res.headers.get("content-type") ?? "";
      if (!ct.startsWith("image/")) return null;
      const buf = new Uint8Array(await res.arrayBuffer());
      // 生成中プレースホルダ等の小さすぎる画像は採用しない
      if (buf.byteLength < 8000 || buf.byteLength > 6_000_000) return null;
      const ext = ct.includes("png") ? "png" : ct.includes("webp") ? "webp" : "jpg";
      const key = `pagewatch/${watchId}/${Date.now()}.${ext}`;
      await ctx.blobs.put(key, buf, { contentType: ct.split(";")[0]!.trim() });
      return key;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

async function screenshotUrl(ctx: Ctx, key: string | null | undefined): Promise<string | null> {
  if (!key) return null;
  try {
    return await ctx.blobs.getUrl(key);
  } catch {
    return null;
  }
}

type PageWatchRow = typeof schema.pageWatches.$inferSelect;

async function fetchPageText(
  url: string,
): Promise<{ text: string; finalUrl: string; structuredAvailability: StructuredAvailability | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; PriceWatch/1.0; +https://example.local)",
        Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8",
        "Accept-Language": "ja,en;q=0.8",
      },
      redirect: "follow",
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const raw = await res.text();
    // 構造化データはテキスト化で消えるため、生HTMLのうちに抽出する
    const structuredAvailability = extractStructuredAvailability(raw);
    const text = stripHtmlToText(raw);
    if (!text) throw new Error("ページからテキストを取得できませんでした");
    return { text, finalUrl: res.url || url, structuredAvailability };
  } finally {
    clearTimeout(timer);
  }
}

async function runPageWatchCheck(
  ctx: Ctx,
  watch: PageWatchRow,
): Promise<{ status: string; notified: boolean; changed: boolean }> {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  const isFirstCheck = !watch.lastHash;
  const prevStatus = watch.lastStatus;
  const prevHash = watch.lastHash;
  const prevFocusHash = watch.focusHash;
  const prevFocusSnippet = watch.focusSnippet;

  let text = "";
  let structured: StructuredAvailability | null = null;
  let fetchError: string | null = null;
  try {
    const fetched = await fetchPageText(watch.url);
    text = fetched.text;
    structured = fetched.structuredAvailability;
  } catch (e) {
    fetchError = e instanceof Error ? e.message : "ページの取得に失敗しました";
  }

  if (fetchError || !text) {
    const errMsg = fetchError ?? "ページの取得に失敗しました";
    await db.insert(schema.pageWatchChecks).values({
      pageWatchId: watch.id,
      status: "error",
      hash: null,
      snippet: null,
      focusSnippet: null,
      prevFocusSnippet,
      diffAdded: null,
      diffRemoved: null,
      screenshotKey: null,
      matchedKeywords: null,
      error: errMsg,
    });
    await db
      .update(schema.pageWatches)
      .set({ lastStatus: "error", lastError: errMsg, lastCheckedAt: now, updatedAt: now })
      .where(eq(schema.pageWatches.id, watch.id));
    const checks = await db
      .select()
      .from(schema.pageWatchChecks)
      .where(eq(schema.pageWatchChecks.pageWatchId, watch.id))
      .orderBy(desc(schema.pageWatchChecks.id));
    if (checks.length > 30) {
      for (const old of checks.slice(30)) {
        await db.delete(schema.pageWatchChecks).where(eq(schema.pageWatchChecks.id, old.id));
      }
    }
    return { status: "error", notified: false, changed: false };
  }

  const hash = simpleHash(text);
  const wholeChanged = prevHash !== null && prevHash !== hash;

  const inKws = splitKeywords(watch.includeKeywords, DEFAULT_IN_STOCK_KEYWORDS);
  const outKws = splitKeywords(watch.excludeKeywords, DEFAULT_OUT_OF_STOCK_KEYWORDS);
  const matchedIn = inKws.filter((k) => text.includes(k));
  const matchedOut = outKws.filter((k) => text.includes(k));

  // 自動フォーカス：価格・在庫が集まる範囲だけを変化判定の対象にする
  const focus = watch.autoFocus ? extractFocus(text, inKws, outKws) : { snippet: text.slice(0, 1400), label: "ページ全体を監視中（自動エリア特定OFF）", anchors: [] as string[] };
  const focusHash = simpleHash(normalizeForHash(focus.snippet));
  const focusChanged = prevFocusHash !== null && prevFocusHash !== focusHash;
  // 自動フォーカスONのときはフォーカス範囲の変化だけを「変化」とみなし、広告等のノイズを無視する
  const changed = watch.autoFocus ? (isFirstCheck ? false : focusChanged) : wholeChanged;
  const diff = computeDiff(prevFocusSnippet, focus.snippet);

  // ---- 在庫判定（誤判定修正） ----
  // 優先順位：
  // 1. 構造化データ（JSON-LD等の availability）を最優先する。本文に「在庫切れ」と
  //    書かれていなくても OutOfStock が宣言されていれば在庫なし。
  // 2. 監視エリア（フォーカス範囲）内の在庫切れキーワードは、在庫ありキーワードより優先する。
  // 3. 「購入する」「販売中」だけの弱い一致では在庫ありにしない（脚注・説明文にも現れるため）。
  //    強い在庫キーワード（在庫あり／カートに入れる等）が監視エリア内にある場合だけ在庫ありとする。
  const isCustomIn = !!(watch.includeKeywords && watch.includeKeywords.trim());
  const matchedInFocus = inKws.filter((k) => focus.snippet.includes(k));
  const matchedOutFocus = outKws.filter((k) => focus.snippet.includes(k));
  const strongIn = matchedIn.filter((k) => !isWeakInStockKeyword(k, isCustomIn));
  const strongInFocus = matchedInFocus.filter((k) => !isWeakInStockKeyword(k, isCustomIn));
  const weakOnlyIn = matchedIn.length > 0 && strongIn.length === 0;

  const structuredNote = structured
    ? `構造化データ:${structured.raw}→${structured.status === "out_of_stock" ? "在庫なし" : "在庫あり"}`
    : null;
  const allMatched = [
    ...(structuredNote ? [structuredNote] : []),
    ...matchedIn.map((k) => `○${k}`),
    ...matchedOut.map((k) => `×${k}`),
    ...(weakOnlyIn && !structured ? ["※弱いキーワードのみのため在庫ありと判定しない"] : []),
  ];

  let status: "in_stock" | "out_of_stock" | "changed" | "unknown" = "unknown";
  if (structured) {
    status = structured.status;
  } else if (matchedOutFocus.length > 0) {
    // 監視エリア内に在庫切れ表示がある → 在庫ありキーワードがあっても在庫なしを優先
    status = "out_of_stock";
  } else if (strongInFocus.length > 0) {
    // 監視エリア内に強い在庫キーワードがある。在庫切れがページ全体の別の場所
    // （関連商品等）にあるだけなら、購入エリアの判定を優先する
    status = "in_stock";
  } else if (matchedOut.length > 0) {
    status = "out_of_stock";
  } else if (strongIn.length > 0) {
    status = "in_stock";
  } else if (changed) status = "changed";
  else status = prevStatus === "error" || prevStatus === "unknown" ? "unknown" : prevStatus === "changed" ? "changed" : prevStatus as typeof status;
  // 弱いキーワードのみで前回が in_stock だった場合、その根拠は失われているため引き継がない
  if (!structured && weakOnlyIn && matchedOut.length === 0 && status === "in_stock") {
    status = changed ? "changed" : "unknown";
  }

  const focusKws = status === "in_stock" ? matchedIn : status === "out_of_stock" ? matchedOut : [...matchedIn, ...matchedOut];
  const snippet = snippetAround(text, focusKws.length ? focusKws : inKws.slice(0, 3));

  // スクリーンショット（取得できなければ null のまま。チェック自体は継続）
  const shotKey = await fetchScreenshot(ctx, watch.id, watch.url);

  await db.insert(schema.pageWatchChecks).values({
    pageWatchId: watch.id,
    status,
    hash,
    snippet: snippet.slice(0, 1200),
    focusSnippet: focus.snippet.slice(0, 1600),
    prevFocusSnippet: prevFocusSnippet ? prevFocusSnippet.slice(0, 1600) : null,
    diffAdded: diff.added.length ? JSON.stringify(diff.added) : null,
    diffRemoved: diff.removed.length ? JSON.stringify(diff.removed) : null,
    screenshotKey: shotKey,
    matchedKeywords: allMatched.length ? allMatched.join(", ") : null,
    error: null,
  });
  const checks = await db
    .select()
    .from(schema.pageWatchChecks)
    .where(eq(schema.pageWatchChecks.pageWatchId, watch.id))
    .orderBy(desc(schema.pageWatchChecks.id));
  if (checks.length > 30) {
    for (const old of checks.slice(30)) {
      await db.delete(schema.pageWatchChecks).where(eq(schema.pageWatchChecks.id, old.id));
    }
  }

  // Notification decision — first check is baseline only
  let notified = false;
  if (!isFirstCheck && watch.enabled && watch.notifyEnabled) {
    const prodRows = await db.select().from(schema.products).where(eq(schema.products.id, watch.productId));
    const product = prodRows[0];
    const productName = product?.name ?? "商品";
    let nType: "in_stock" | "page_changed" | null = null;
    let nTitle = "";
    let nMessage = "";
    if (watch.notifyOnInStock && status === "in_stock" && prevStatus !== "in_stock") {
      nType = "in_stock";
      nTitle = `📦 入荷の可能性：${productName}（${watch.label}）`;
      nMessage = structured
        ? `監視ページの構造化データが在庫あり（${structured.raw}）を示しました。前回は「${prevStatus === "out_of_stock" ? "在庫なし" : prevStatus}」でした。ページを確認してください：${watch.url}`
        : `監視ページで入荷を示すキーワード（${strongIn.join("、") || matchedIn.join("、") || "在庫あり"}）が検出されました。前回は「${prevStatus === "out_of_stock" ? "在庫なし" : prevStatus}」でした。ページを確認してください：${watch.url}`;
    } else if (watch.notifyOnAnyChange && changed && status !== "in_stock") {
      if (watch.lastNotifiedHash !== focusHash) {
        nType = "page_changed";
        nTitle = `🔄 ページ変化：${productName}（${watch.label}）`;
        const diffText = [
          diff.added.length ? `追加：${diff.added.slice(0, 8).join("、")}` : "",
          diff.removed.length ? `消失：${diff.removed.slice(0, 8).join("、")}` : "",
        ].filter(Boolean).join("／");
        nMessage = `監視エリア（自動特定）の内容が前回から変わりました（状態：${status}）${diffText ? `。${diffText}` : ""}。ページを確認してください：${watch.url}`;
      }
    } else if (watch.notifyOnAnyChange && changed && status === "in_stock" && !watch.notifyOnInStock) {
      if (watch.lastNotifiedHash !== focusHash) {
        nType = "page_changed";
        nTitle = `🔄 ページ変化：${productName}（${watch.label}）`;
        nMessage = `監視エリアの内容が変わり、入荷を示すキーワードが検出されました。ページを確認してください：${watch.url}`;
      }
    }
    if (nType && watch.lastNotifiedHash !== focusHash) {
      await db.insert(schema.notifications).values({
        productId: watch.productId,
        type: nType,
        title: nTitle,
        message: nMessage,
        price: null,
        previousPrice: null,
        store: watch.label,
        pageWatchId: watch.id,
      });
      const allN = await db.select().from(schema.notifications).orderBy(desc(schema.notifications.id));
      if (allN.length > 30) {
        for (const old of allN.slice(30)) {
          await db.delete(schema.notifications).where(eq(schema.notifications.id, old.id));
        }
      }
      notified = true;
    }
  }

  await db
    .update(schema.pageWatches)
    .set({
      lastHash: hash,
      focusHash,
      focusSnippet: focus.snippet.slice(0, 1600),
      focusLabel: focus.label,
      lastScreenshotKey: shotKey ?? watch.lastScreenshotKey,
      lastTextSnippet: snippet.slice(0, 1200),
      lastStatus: status,
      lastMatchedKeywords: allMatched.length ? allMatched.join(", ") : null,
      lastError: null,
      lastCheckedAt: now,
      lastChangedAt: changed ? now : watch.lastChangedAt,
      lastNotifiedHash: notified ? focusHash : watch.lastNotifiedHash,
      lastNotifiedStatus: notified ? status : watch.lastNotifiedStatus,
      updatedAt: now,
    })
    .where(eq(schema.pageWatches.id, watch.id));

  return { status, notified, changed };
}

function isPageWatchDue(w: { lastCheckedAt: Date | null; intervalMinutes: number }, now = new Date()): boolean {
  if (!w.lastCheckedAt) return true;
  return now.getTime() - w.lastCheckedAt.getTime() >= w.intervalMinutes * 60_000;
}

async function bestOffer(
  ctx: Ctx,
  productId: number,
): Promise<{ price: number | null; store: string | null }> {
  const db = ctx.db<typeof schema>();
  const allRows = await db
    .select()
    .from(schema.offers)
    .where(eq(schema.offers.productId, productId));
  // 通知判定の基準にする最安は定額出品だけから計算する。入札価格は変動するため
  // 基準には使わない（2026-11-21 ユーザー指定）。
  const rows = allRows.filter((r) => (r as { isBid?: boolean }).isBid !== true);
  const inStock = rows.filter((r) => r.inStock);
  const pool = inStock.length ? inStock : rows;
  let best: (typeof rows)[number] | null = null;
  let bestEff: number | null = null;
  for (const r of pool) {
    const e = effective(r);
    if (bestEff === null || e < bestEff) {
      bestEff = e;
      best = r;
    }
  }
  return { price: bestEff, store: best?.store ?? null };
}

type ProductRow = typeof schema.products.$inferSelect;

// 監視チェックで見つかった最安候補が通知条件に当たれば、通知を1件作る。
// 比較の基準は「前回チェック時の候補価格」（なければ現在の最安オファー実質価格）。
// 値下がり通知は、商品に設定された金額しきい値（円）／割合しきい値（%）を満たしたときだけ送る。
// 通知メッセージには前回→今回の価格と、値下がり額・値下がり率を必ず入れる。
// 同じ価格では再通知しない（lastNotifiedPriceで重複防止）。
async function maybeNotify(
  ctx: Ctx,
  product: ProductRow,
  candidate: { price: number; store: string | null } | null,
  previousBest: number | null,
): Promise<boolean> {
  if (!product.watch || !product.notifyEnabled) return false;
  if (!candidate) return false;
  if (product.lastNotifiedPrice === candidate.price) return false;
  const db = ctx.db<typeof schema>();
  const reference = product.lastCandidatePrice ?? previousBest;
  const dropAmount = reference != null ? reference - candidate.price : null;
  const dropPercent =
    reference != null && reference > 0 && dropAmount != null
      ? Math.round((dropAmount / reference) * 1000) / 10
      : null;
  let type: "target_reached" | "price_drop" | null = null;
  let title = "";
  let message = "";
  if (
    product.notifyOnTarget &&
    product.targetPrice != null &&
    candidate.price <= product.targetPrice
  ) {
    type = "target_reached";
    title = `🎯 目標価格を下回りました：${product.name}`;
    const dropText =
      dropAmount != null && dropAmount > 0
        ? `前回 ${reference!.toLocaleString("ja-JP")}円 → 今回 ${candidate.price.toLocaleString("ja-JP")}円（${dropAmount.toLocaleString("ja-JP")}円／${dropPercent}% 安くなりました）。`
        : `今回の候補は ${candidate.price.toLocaleString("ja-JP")}円です。`;
    message = `${candidate.store ?? "店舗不明"} で目標価格 ${product.targetPrice.toLocaleString("ja-JP")}円を下回る候補が見つかりました。${dropText}候補の内容を確認してオファーに追加してください。`;
  } else if (
    product.notifyOnPriceDrop &&
    reference != null &&
    dropAmount != null &&
    dropAmount > 0
  ) {
    const amountThreshold = product.notifyDropAmount;
    const percentThreshold = product.notifyDropPercent;
    let meets = true;
    if (amountThreshold != null || percentThreshold != null) {
      meets =
        (amountThreshold != null && dropAmount >= amountThreshold) ||
        (percentThreshold != null && dropPercent != null && dropPercent >= percentThreshold);
    }
    if (meets) {
      type = "price_drop";
      title = `📉 値下がり：${product.name}（−${dropAmount.toLocaleString("ja-JP")}円／−${dropPercent}%）`;
      message = `前回 ${reference.toLocaleString("ja-JP")}円 → 今回 ${candidate.price.toLocaleString("ja-JP")}円。前回より ${dropAmount.toLocaleString("ja-JP")}円（${dropPercent}%）安い候補${candidate.store ? `（${candidate.store}）` : ""}が見つかりました。候補の内容を確認してください。`;
    }
  }
  if (!type) return false;
  await db.insert(schema.notifications).values({
    productId: product.id,
    type,
    title,
    message,
    price: candidate.price,
    previousPrice: reference,
    store: candidate.store,
  });
  await db
    .update(schema.products)
    .set({ lastNotifiedPrice: candidate.price })
    .where(eq(schema.products.id, product.id));
  // 通知は最新30件まで保持
  const all = await db
    .select()
    .from(schema.notifications)
    .orderBy(desc(schema.notifications.id));
  if (all.length > 30) {
    for (const old of all.slice(30)) {
      await db.delete(schema.notifications).where(eq(schema.notifications.id, old.id));
    }
  }
  return true;
}

async function snapshotProduct(
  ctx: Ctx,
  productId: number,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  const allRows = await db
    .select()
    .from(schema.offers)
    .where(eq(schema.offers.productId, productId));
  // 価格推移に記録する最安は定額出品だけから計算する。入札価格は変動するため
  // 記録せず、現在の表示のみに使う（2026-11-21 ユーザー指定）。
  const rows = allRows.filter((r) => (r as { isBid?: boolean }).isBid !== true);
  const inStock = rows.filter((r) => r.inStock);
  const pool = inStock.length ? inStock : rows;
  let best: (typeof rows)[number] | null = null;
  let bestEff: number | null = null;
  for (const r of pool) {
    const e = effective(r);
    if (bestEff === null || e < bestEff) {
      bestEff = e;
      best = r;
    }
  }
  // 新品／中古を分けた最安も記録する（混ぜた最安だけだと推移グラフで区分が分からなくなるため）
  const bestForCondition = (cond: string) => {
    const condRows = rows.filter((r) => ((r as { condition?: string }).condition ?? "new") === cond);
    const condInStock = condRows.filter((r) => r.inStock);
    const condPool = condInStock.length ? condInStock : condRows;
    let b: (typeof rows)[number] | null = null;
    let bEff: number | null = null;
    for (const r of condPool) {
      const e = effective(r);
      if (bEff === null || e < bEff) {
        bEff = e;
        b = r;
      }
    }
    return { price: bEff, store: b?.store ?? null };
  };
  const bestNew = bestForCondition("new");
  const bestUsed = bestForCondition("used");
  // 「フリマ状態不明」区分は廃止したため記録しない（列は過去の記録の互換用に残し null）
  const bestMarketplace = { price: null as number | null, store: null as string | null };
  // 入札価格は推移に記録しない（旧区分の列は過去の記録の互換用に残し、新規は null）
  const bestAuction = { price: null as number | null, store: null as string | null };
  const dateKey = todayKey(await loadUserTimeZone(ctx));
  const existing = await db
    .select()
    .from(schema.priceHistory)
    .where(eq(schema.priceHistory.productId, productId))
    .orderBy(desc(schema.priceHistory.id));
  const sameDay = existing.find((h) => h.recordedDate === dateKey);
  if (sameDay) {
    // update today's snapshot to latest best
    await db
      .update(schema.priceHistory)
      .set({
        bestEffectivePrice: bestEff,
        bestStore: best?.store ?? null,
        bestNewEffectivePrice: bestNew.price,
        bestNewStore: bestNew.store,
        bestUsedEffectivePrice: bestUsed.price,
        bestUsedStore: bestUsed.store,
        bestMarketplaceEffectivePrice: bestMarketplace.price,
        bestMarketplaceStore: bestMarketplace.store,
        bestAuctionEffectivePrice: bestAuction.price,
        bestAuctionStore: bestAuction.store,
        recordedAt: new Date(),
      })
      .where(eq(schema.priceHistory.id, sameDay.id));
  } else if (bestEff !== null) {
    await db.insert(schema.priceHistory).values({
      productId,
      bestEffectivePrice: bestEff,
      bestStore: best?.store ?? null,
      bestNewEffectivePrice: bestNew.price,
      bestNewStore: bestNew.store,
      bestUsedEffectivePrice: bestUsed.price,
      bestUsedStore: bestUsed.store,
      bestMarketplaceEffectivePrice: bestMarketplace.price,
      bestMarketplaceStore: bestMarketplace.store,
      bestAuctionEffectivePrice: bestAuction.price,
      bestAuctionStore: bestAuction.store,
      recordedDate: dateKey,
    });
  }
}

// 商品名（＋任意でブランド／既知の一部コード）から JAN・型番・メーカー型番をWebで自動取得する。
// 取得値は「検索結果の本文に実際に現れたもの」だけを採用する（推測でコードを作らない）。
// 自動確定の条件は JAN・型番・メーカー型番すべてで1つに統一する（ユーザー合意・これのみ）：
// 「公式ページまたは販売ページで、商品名と一緒に確認できたコード」だけを自動確定する。
// JANはこれに加えてチェックディジット検証＋日本のJAN（45/49始まり）を必須とする。
// 検索結果に何件出たか、ブログ・ニュース・比較記事に出たかでは確定しない。
// 生成AI（推論）の抽出結果はそのまま信用せず、必ずこの単一条件で照合してから採用する。
// 公式ページと販売ページは本文を直接取得して照合する（スニペットだけに頼らない）。
// 条件を満たさないコードは候補フィールドに分けて返すだけで自動保存しない。
// 出典を並べてユーザーに確認してもらう運用はしない（煩雑なため）。確認できないものは空欄のままにし、
// 登録後にユーザーが商品の編集フォームから手入力・修正できる。
// 最終保存経路（createProduct / autoFillProductIdentifiers / フォームの自動入力）は
// janCode / modelNumbers / manufacturerCodes（＝単一条件を満たしたもの）だけを使い、候補は一切保存しない。
type LookupResult = {
  // janCode は「自動確定できる」と検証できたJANだけ。未検証の最有力候補は janCandidate に分けて返し、自動保存しない。
  janCode: string | null;
  janCandidate: string | null;
  janVerified: boolean;
  // modelNumbers / manufacturerCodes は検証できたものだけ。未検証は候補フィールドに分ける。
  modelNumbers: string | null;
  modelCandidates: string | null;
  manufacturerCodes: string | null;
  manufacturerCandidates: string | null;
  sources: { title: string; url: string | null }[];
  officialSources: { title: string; url: string | null }[];
};

function hostOf(url: string | null | undefined): string {
  if (!url) return "";
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

// 公式サイトらしいドメイン判定に使うブランド語（ブランド名＋商品名の先頭語。例：UGREEN）
function officialTokensFor(brand: string | null | undefined, name: string): string[] {
  const toks = new Set<string>();
  const add = (s: string | null | undefined) => {
    if (!s) return;
    for (const w of s.toLowerCase().split(/[^a-z0-9]+/)) if (w.length >= 3) toks.add(w);
  };
  add(brand);
  add(name.split(/\s+/)[0]);
  return [...toks];
}

function isOfficialResult(
  r: { url: string | null; title: string; source: string | null },
  tokens: string[],
): boolean {
  const host = hostOf(r.url);
  if (!host) return false;
  if (tokens.some((t) => host.includes(t))) return true;
  const head = `${r.title} ${r.source ?? ""}`;
  return /公式/.test(head) && tokens.some((t) => head.toLowerCase().includes(t));
}

// コードの近くにあるラベルから、そのコードが「型番」か「メーカー型番」かを推定する。
// 例：「メーカー型番：55220B」と書かれていればメーカー型番側が正しい（型番欄への混入を防ぐ）。
function labelHintForCode(texts: string[], code: string): "model" | "manufacturer" | null {
  let modelVotes = 0;
  let mfrVotes = 0;
  const needle = code.toLowerCase();
  if (needle.length < 3) return null;
  for (const raw of texts) {
    const t = raw.toLowerCase();
    let idx = t.indexOf(needle);
    let guard = 0;
    while (idx >= 0 && guard < 6) {
      const before = t.slice(Math.max(0, idx - 40), idx);
      if (/メーカー型番|メーカー品番|管理型番|製造元品番|manufacturer|mfr|sku/.test(before)) mfrVotes++;
      else if (/製品型番|モデル番号|モデル|型番|品番|model/.test(before)) modelVotes++;
      idx = t.indexOf(needle, idx + needle.length);
      guard++;
    }
  }
  if (mfrVotes > modelVotes) return "manufacturer";
  if (modelVotes > mfrVotes) return "model";
  return null;
}

async function lookupIdentifiersInternal(
  ctx: Ctx,
  args: { name: string; brand?: string | null; knownJan?: string | null; knownModels?: string | null },
): Promise<LookupResult> {
  const base = `${args.brand ? args.brand + " " : ""}${args.name}`.trim();
  const queries = [
    `${base} 公式 製品情報 仕様 型番 JAN`,
    `${base} 公式サイト 仕様 メーカー型番`,
    `${base} JANコード ヨドバシ 楽天`,
    `${base} JANコード 型番`,
    `${base} 仕様 JAN 型番 メーカー型番`,
    ...(args.knownModels ? [`${splitCodes(args.knownModels)[0] ?? ""} JANコード`] : []),
    `${base} JAN`,
  ].filter((q) => q.trim().length > 3);
  type R = { title: string; url: string | null; source: string | null; snippet: string | null };
  const results: R[] = [];
  const seenUrl = new Set<string>();
  for (const q of queries.slice(0, 5)) {
    try {
      const res = await ctx.tool.web_search(q);
      const content = (res as { content?: { results?: R[] } }).content;
      for (const r of content?.results ?? []) {
        const key = r.url ?? r.title;
        if (seenUrl.has(key)) continue;
        seenUrl.add(key);
        results.push(r);
        if (results.length >= 16) break;
      }
    } catch { /* best effort */ }
    if (results.length >= 16) break;
  }
  if (!results.length) return { janCode: null, janCandidate: null, janVerified: false, modelNumbers: null, modelCandidates: null, manufacturerCodes: null, manufacturerCandidates: null, sources: [], officialSources: [] };
  const allText = results.map((r) => `${r.title} ${r.snippet ?? ""}`).join("\n");
  // JANの誤混入を防ぐ：タイトルが商品名／型番トークンに一致する結果の本文を優先して抽出する
  const nameTokens = (args.name.match(/[A-Za-z]{2,}[\d][A-Za-z0-9\-]*(?:\/[A-Za-z0-9]+)?|[A-Za-z]+[\d]{3,}[A-Za-z]*/g) ?? []).map((s) => s.toLowerCase());
  const titleMatched = nameTokens.length
    ? results.filter((r) => nameTokens.some((tok) => r.title.toLowerCase().replace(/[\s\-]/g, "").includes(tok.replace(/[\s\-]/g, ""))))
    : results;
  const matchedText = (titleMatched.length ? titleMatched : results).map((r) => `${r.title} ${r.snippet ?? ""}`).join("\n");
  // 公式製品情報ページを最優先の根拠にする：ブランドの公式ドメインで、かつこの商品を指している結果だけを公式として扱い、
  // そのページ本文を直接取得して照合に使う（スニペットだけに頼らない）。取得できなければスニペットで代替する。
  const officialTokenList = officialTokensFor(args.brand, args.name);
  const officialResults = results.filter((r) => {
    if (!isOfficialResult(r, officialTokenList)) return false;
    const tx = `${r.title} ${r.snippet ?? ""}`;
    return titleMatched.includes(r) || nameTokens.some((tok) => textContainsCode(tx, tok)) || (args.brand ? tx.toLowerCase().includes(args.brand.toLowerCase()) : false);
  });
  const officialTexts: string[] = officialResults.map((r) => `${r.title} ${r.snippet ?? ""}`);
  const officialFetchedTexts: string[] = [];
  for (const r of officialResults.slice(0, 2)) {
    if (!r.url) continue;
    try {
      const fetched = await fetchPageText(r.url);
      if (fetched.text) officialFetchedTexts.push(fetched.text.slice(0, 40000));
    } catch { /* 公式ページ本文が取れなくてもスニペットで照合を続ける */ }
  }
  officialTexts.push(...officialFetchedTexts);
  const officialTextJoined = officialTexts.join("\n");
  const officialSources = officialResults.slice(0, 3).map((r) => ({ title: r.title.slice(0, 200), url: r.url ?? null }));
  // ---- 自動確定の単一条件（ユーザー合意・これのみ） ----
  // JAN・型番・メーカー型番すべてについて、自動確定するのは
  // 「公式ページまたは販売ページで、商品名と一緒に確認できたコード」だけ。
  // ブログ・ニュース・比較記事・検索結果の件数（例：2件に出た）だけでは確定しない。
  // 確認できないコードは空欄のままにし、出典表示やユーザー確認フローは行わない（煩雑なため）。
  // 登録後にユーザーが編集フォームから手入力・修正できることが前提。
  const JP_RETAILER_HOSTS = ["yodobashi.com", "biccamera.com", "amazon.co.jp", "rakuten.co.jp", "kakaku.com", "joshinweb.jp", "pc-koubou.jp", "sofmap.com", "dospara.co.jp", "tsukumo.co.jp", "edion.com", "kojima.net", "nojima.co.jp", "yamada-denki.jp", "ksdenki.com", "shopping.yahoo.co.jp"];
  const isRetailerResult = (r: R): boolean => {
    const host = hostOf(r.url);
    return !!host && JP_RETAILER_HOSTS.some((h) => host === h || host.endsWith(`.${h}`) || host.includes(h));
  };
  const retailerResults = results.filter((r) => isRetailerResult(r));
  // 販売ページ本文も直接取得して照合する（スニペットにコードと商品名が同時に出ない場合があるため）。
  // 取得対象はタイトルが商品名トークンに一致した販売ページだけに絞る。
  const retailerMatched = retailerResults.filter((r) => titleMatched.includes(r) || nameTokens.some((tok) => textContainsCode(`${r.title} ${r.snippet ?? ""}`, tok)));
  const retailerFetchedTexts: string[] = [];
  for (const r of retailerMatched.slice(0, 2)) {
    if (!r.url) continue;
    try {
      const fetched = await fetchPageText(r.url);
      if (fetched.text) retailerFetchedTexts.push(fetched.text.slice(0, 40000));
    } catch { /* 販売ページ本文が取れなくてもスニペットで照合を続ける */ }
  }
  const retailerSnippetTexts: string[] = retailerResults.map((r) => `${r.title} ${r.snippet ?? ""}`);
  // テキストが「この商品を指している」と言えるか：商品名トークン、ブランド、商品名の断片のいずれかを含む
  const fallbackNameTokens: string[] = (() => {
    if (nameTokens.length) return nameTokens;
    const toks = args.name.toLowerCase().split(/[\s\-_/]+/).filter((w) => w.length >= 3);
    if (args.brand) toks.push(args.brand.toLowerCase());
    return [...new Set(toks)];
  })();
  const textHasProductName = (text: string): boolean => {
    if (!fallbackNameTokens.length) return false;
    return fallbackNameTokens.some((tok) => textContainsCode(text, tok));
  };
  // 公式で確認できたか：公式スニペットに商品名と一緒に載っている、または
  // この商品の公式ページとして特定して直接取得した本文に載っている（ページ自体がこの商品のページ）
  const confirmedOnOfficial = (code: string): boolean => {
    if (officialFetchedTexts.some((t) => textContainsCode(t, code))) return true;
    return officialResults.some((r) => {
      const tx = `${r.title} ${r.snippet ?? ""}`;
      return textContainsCode(tx, code) && textHasProductName(tx);
    });
  };
  // 販売ページで確認できたか：販売ページのスニペットに商品名と一緒に載っている、または
  // 商品名に一致した販売ページとして直接取得した本文に載っている
  const confirmedOnRetailer = (code: string): boolean => {
    if (retailerFetchedTexts.some((t) => textContainsCode(t, code))) return true;
    return retailerSnippetTexts.some((tx) => textContainsCode(tx, code) && textHasProductName(tx));
  };
  const confirmedWithProductName = (code: string): boolean => {
    if (textContainsCode(args.name, code)) return true; // ユーザーが入力した商品名に含まれるコードは、その商品のものとして扱える
    return confirmedOnOfficial(code) || confirmedOnRetailer(code);
  };
  // JAN候補の収集（出現回数は優先順位付けだけに使い、確定条件には使わない）
  type JanStat = { count: number };
  const janStats = new Map<string, JanStat>();
  for (const r of results) {
    const text = `${r.title} ${r.snippet ?? ""}`;
    const foundHere = new Set((text.match(/\b\d{13}\b|\b\d{8}\b/g) ?? []).filter((c) => isValidJan(c)));
    for (const c of foundHere) {
      const s = janStats.get(c) ?? { count: 0 };
      s.count++;
      janStats.set(c, s);
    }
  }
  for (const t of [...officialFetchedTexts, ...retailerFetchedTexts]) {
    for (const c of new Set((t.match(/\b\d{13}\b|\b\d{8}\b/g) ?? []).filter((x) => isValidJan(x)))) {
      if (!janStats.has(c)) janStats.set(c, { count: 1 });
    }
  }
  let janCandidate: string | null = null;
  let janVerified = false;
  {
    const sortJan = (a: [string, JanStat], b: [string, JanStat]): number => {
      const jpA = a[0].startsWith("45") || a[0].startsWith("49") ? 1 : 0;
      const jpB = b[0].startsWith("45") || b[0].startsWith("49") ? 1 : 0;
      if (jpA !== jpB) return jpB - jpA;
      return b[1].count - a[1].count;
    };
    const entries = [...janStats.entries()];
    // JANの確定も単一条件のみ：日本のJAN（45/49始まり）かつチェックディジット検証済みで、
    // 公式ページまたは販売ページで商品名と一緒に確認できた場合だけ確定する。
    const verifiedEntries = entries.filter(([code]) => (code.startsWith("45") || code.startsWith("49")) && confirmedWithProductName(code)).sort(sortJan);
    const bestVerified = verifiedEntries[0];
    if (bestVerified) {
      janCandidate = bestVerified[0];
      janVerified = true;
    } else {
      const top = [...entries].sort(sortJan)[0];
      janCandidate = top ? top[0] : null;
      janVerified = false;
    }
  }
  let janCode: string | null = args.knownJan && isValidJan(args.knownJan) ? normalizeJan(args.knownJan) : (janVerified ? janCandidate : null);
  let modelNumbers: string | null = null;
  let modelCandidates: string | null = null;
  let manufacturerCodes: string | null = null;
  let manufacturerCandidates: string | null = null;
  try {
    const outSchema = z.object({
      janCode: z.string().nullable(),
      modelNumbers: z.array(z.string()),
      manufacturerCodes: z.array(z.string()),
    });
    const lines = results.slice(0, 10).map((r, i) => `[${i}]${officialResults.includes(r) ? "【公式】" : ""} title: ${r.title}\nsource: ${r.source ?? ""}\nsnippet: ${(r.snippet ?? "").slice(0, 700)}`).join("\n\n");
    const officialSection = officialFetchedTexts.length
      ? `\n\n【公式製品ページの本文（最優先の根拠）】\n${officialFetchedTexts.join("\n---\n").slice(0, 5000)}\n【公式本文ここまで】`
      : "";
    const out = await ctx.inference.complete(
      `以下は商品「${base}」のWeb検索結果です。この商品自体の JANコード（13桁または8桁の数字、本文に明記されている場合のみ）、製品型番／モデル番号（「型番」「モデル番号」とラベルされて本文に明記されているもの）、メーカー型番・管理型番（「メーカー型番」「管理型番」「品番」とラベルされて本文に明記されているもの）を抽出してください。型番とメーカー型番を取り違えないでください：メーカーの品番・管理番号として書かれたコードはメーカー型番に入れ、型番には入れないでください。【公式】と付いた結果と公式製品ページの本文を最優先の根拠とし、それらと矛盾するコードは含めないでください。JANが複数ある場合は日本のJAN（45または49で始まるもの）を優先してください。本文に無いものは推測せず、JANはnull、配列は空にしてください。アクセサリや別モデルのコードは含めないでください。\n\n${lines}${officialSection}`,
      { schema: outSchema },
    );
    // Grounding: inferenceのJANは単独では確定しない。単一条件（公式／販売ページで商品名と一緒に確認できた）
    // を満たす場合だけ採用する。統計側で既に確定済みの janCode がある場合はそちらを優先する。
    if (!args.knownJan && !janCode && out.janCode && isValidJan(out.janCode)) {
      const inferred = normalizeJan(out.janCode);
      if (inferred && (inferred.startsWith("45") || inferred.startsWith("49")) && confirmedWithProductName(inferred)) {
        janCode = inferred;
        janCandidate = inferred;
        janVerified = true;
      }
    }
    // ---- 型番・メーカー型番の検証（「確認できなければ自動保存しない」方針） ----
    // 推論が返したコードは、まず「どこかの本文に実在する」ことを確認し（grounding）、
    // 次に外側で定義した単一条件 confirmedWithProductName（公式／販売ページ＋商品名）で「確定」と「候補」に分ける。
    // 以前の実装は「全検索結果のどこかに1回出た」だけで型番を確定し、「型番と同じ結果に現れた」だけで
    // メーカー型番を確定していたため、別モデルのコード（例：別機種の管理型番）が混入した。その判定は廃止する。
    const groundText = `${allText}\n${officialTextJoined}\n${retailerFetchedTexts.join("\n")}`;
    const dedupeCodes = (list: string[]): string[] => {
      const seen = new Set<string>();
      const outList: string[] = [];
      for (const raw of list) {
        const t = raw.trim();
        if (t.length < 3) continue;
        const key = t.toLowerCase().replace(/[\s\-_/]/g, "");
        if (seen.has(key)) continue;
        seen.add(key);
        outList.push(t);
      }
      return outList;
    };
    const groundedModels = dedupeCodes(out.modelNumbers.filter((m) => textContainsCode(groundText, m))).slice(0, 8);
    const groundedMfr = dedupeCodes(out.manufacturerCodes.filter((m) => textContainsCode(groundText, m))).slice(0, 8);
    // ラベルによる振り分け直し：「メーカー型番：…」と書かれたコードは型番からメーカー型番へ移す（逆も同様）
    const labelTexts = [officialTextJoined, matchedText, allText];
    const modelPool: string[] = [];
    const mfrPool: string[] = [];
    for (const code of groundedModels) {
      if (labelHintForCode(labelTexts, code) === "manufacturer" && !groundedMfr.some((g) => g.toLowerCase() === code.toLowerCase())) mfrPool.push(code);
      else modelPool.push(code);
    }
    for (const code of groundedMfr) {
      if (modelPool.some((g) => g.toLowerCase() === code.toLowerCase())) continue; // 両方に挙がったコードはラベル判定済みの側を優先
      if (labelHintForCode(labelTexts, code) === "model") modelPool.push(code);
      else mfrPool.push(code);
    }
    // 決定的な補完：公式／販売ページ本文の「メーカー型番：…」「型番：…」等のラベル付き表記からもコードを拾う。
    // 推論が取りこぼす／取り違える場合（例：ヨドバシのタイトル・仕様表にある 55220B を拾わず別モデルを返す）への対策。
    // 拾ったコードも必ず下の単一条件（confirmedWithProductName）を通すので、条件を満たさなければ候補止まりになる。
    {
      const confirmedSourceTexts = [...officialTexts, ...retailerSnippetTexts, ...retailerFetchedTexts];
      const pushUnique = (pool: string[], code: string) => {
        const c = code.trim().replace(/\/+$/, "");
        if (c.length < 3 || c.length > 30) return;
        if (/^\d{8}$|^\d{13}$/.test(c)) return; // JANはここでは扱わない
        if (pool.some((g) => g.toLowerCase().replace(/[\s\-_/]/g, "") === c.toLowerCase().replace(/[\s\-_/]/g, ""))) return;
        if (modelPool.some((g) => g.toLowerCase() === c.toLowerCase()) || mfrPool.some((g) => g.toLowerCase() === c.toLowerCase())) return;
        pool.push(c);
      };
      for (const t of confirmedSourceTexts) {
        // コードの文字種にはスラッシュも含める（「MU9D3J/A」を途中で切らず1つの型番として拾う）
        for (const m of t.matchAll(/(?:メーカー型番|メーカー品番|管理型番|製造元品番|manufacturer(?:\s*part)?(?:\s*number)?|mpn)\s*[:：]?\s*([A-Za-z0-9][A-Za-z0-9\-/]{2,})/gi)) {
          if (m[1]) pushUnique(mfrPool, m[1]);
        }
        for (const m of t.matchAll(/(?:製品型番|型番|モデル番号|モデルナンバー|model(?:\s*number)?)\s*[:：]?\s*([A-Za-z0-9][A-Za-z0-9\-/]{2,})/gi)) {
          if (m[1]) pushUnique(modelPool, m[1]);
        }
      }
    }
    // 自動確定は外側の confirmedWithProductName（単一条件）のみで判定する。それ以外は候補止まりで自動保存しない。
    const verifiedModels: string[] = [];
    const unverifiedModels: string[] = [];
    for (const code of modelPool) (confirmedWithProductName(code) ? verifiedModels : unverifiedModels).push(code);
    const verifiedMfr: string[] = [];
    const unverifiedMfr: string[] = [];
    for (const code of mfrPool) (confirmedWithProductName(code) ? verifiedMfr : unverifiedMfr).push(code);
    modelNumbers = verifiedModels.length ? verifiedModels.slice(0, 6).join(", ") : null;
    modelCandidates = unverifiedModels.length ? unverifiedModels.slice(0, 6).join(", ") : null;
    manufacturerCodes = verifiedMfr.length ? verifiedMfr.slice(0, 6).join(", ") : null;
    manufacturerCandidates = unverifiedMfr.length ? unverifiedMfr.slice(0, 6).join(", ") : null;
  } catch { /* 推論が失敗したら識別子は補完しない（候補も出さない） */ }
  // 商品名自体に型番らしいトークンが含まれていれば、それはユーザーが入力した情報なので型番として使う（例：DXP8800 Plus）
  if (!modelNumbers) {
    const tokens = args.name.match(/[A-Za-z]{2,}[\d][A-Za-z0-9\-]*(?:\/[A-Za-z0-9]+)?|[A-Za-z]+[\d]{3,}[A-Za-z]*/g) ?? [];
    if (tokens.length) modelNumbers = tokens.slice(0, 3).join(", ");
  }
  return {
    janCode,
    janCandidate,
    janVerified,
    modelNumbers,
    modelCandidates,
    manufacturerCodes,
    manufacturerCandidates,
    sources: results.slice(0, 5).map((r) => ({ title: r.title.slice(0, 200), url: r.url ?? null })),
    officialSources,
  };
}

// 価格.comに掲載がある商品について、掲載店舗ごとの価格情報を自動で取り込む。
// 取り込むのは価格情報だけ（店舗名・価格・送料・在庫/発送目安・ポイント・店舗ページへのリンク）。
// 取込分は offers.source="kakaku" として自動管理し、再取込時は最新の掲載内容で置き換える
// （手入力や候補から追加した source="manual" のオファーには触れない）。価格.comの掲載は新品が対象。
// 価格.com自身のサイト内検索で掲載ページを特定する（Web検索の索引に依存しない確実な経路）。
// 検索結果の商品タイトルが、JAN・型番・メーカー型番・商品名トークンと一致した場合だけ採用する。
async function searchKakakuSite(
  product: { name: string; brand: string | null; janCode?: string | null; modelNumbers?: string | null; manufacturerCodes?: string | null },
  keyword: string,
  exactKeyword: boolean,
): Promise<string | null> {
  let html = "";
  try {
    html = await fetchKakakuHtml(`https://kakaku.com/search_results/${encodeURIComponent(keyword)}/`);
  } catch {
    return null;
  }
  const jan = normalizeJan(product.janCode);
  const models = splitCodes(product.modelNumbers);
  const mfrs = splitCodes(product.manufacturerCodes);
  const nameTokens = `${product.brand ?? ""} ${product.name}`.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3);
  const byId = new Map<string, string>();
  const re = /href="(https:\/\/kakaku\.com\/item\/(K\d+|\d+)\/)"[^>]*>([\s\S]*?)<\/a>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    if (!m[1] || !m[2]) continue;
    const title = m[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    const prev = byId.get(m[1]);
    if (!prev || title.length > prev.length) byId.set(m[1], title);
  }
  let best: { url: string; score: number } | null = null;
  for (const [url, title] of byId) {
    let score = 0;
    if (jan && textContainsCode(title, jan)) score += 100;
    for (const mo of models) if (textContainsCode(title, mo)) score += 40;
    for (const mf of mfrs) if (textContainsCode(title, mf)) score += 25;
    const tokenHits = nameTokens.filter((t) => title.toLowerCase().replace(/[\s\-]/g, "").includes(t.replace(/[\s\-]/g, ""))).length;
    score += tokenHits * 10;
    if (score > (best?.score ?? -1)) best = { url, score };
  }
  if (!best) return null;
  // JANなど識別子での完全検索で結果が1件だけなら、その商品として採用する
  if (exactKeyword && byId.size === 1) return best.url;
  return best.score >= 40 || (best.score >= 20 && nameTokens.length > 0) ? best.url : null;
}

async function findKakakuUrl(
  ctx: Ctx,
  product: { name: string; brand: string | null; janCode?: string | null; modelNumbers?: string | null; manufacturerCodes?: string | null; kakakuUrl?: string | null },
): Promise<string | null> {
  if (product.kakakuUrl) {
    const saved = extractKakakuUrlFromUrl(product.kakakuUrl);
    if (saved) return saved;
  }
  // まず価格.comのサイト内検索で探す（JAN→型番→商品名の順）
  const janForSearch = normalizeJan(product.janCode);
  const modelList = splitCodes(product.modelNumbers);
  const siteKeywords: { kw: string; exact: boolean }[] = [
    ...(janForSearch ? [{ kw: janForSearch, exact: true }] : []),
    ...(modelList[0] ? [{ kw: modelList[0], exact: true }] : []),
    { kw: `${product.brand ? product.brand + " " : ""}${product.name}`, exact: false },
  ];
  for (const { kw, exact } of siteKeywords) {
    const found = await searchKakakuSite(product, kw, exact);
    if (found) return found;
  }
  const jan = normalizeJan(product.janCode);
  const models = splitCodes(product.modelNumbers);
  const brandPrefix = product.brand ? product.brand + " " : "";
  const queries = [
    ...(jan ? [`${jan} 価格.com`] : []),
    `${brandPrefix}${product.name} 価格.com`,
    ...(models[0] ? [`${brandPrefix}${models[0]} 価格.com`] : []),
  ];
  const nameTokens = (product.name.match(/[A-Za-z]{2,}[\d][A-Za-z0-9\-]*(?:\/[A-Za-z0-9]+)?|[A-Za-z]+[\d]{3,}[A-Za-z]*/g) ?? []).map((s) => s.toLowerCase().replace(/[\s\-]/g, ""));
  for (const q of queries) {
    try {
      const res = await ctx.tool.web_search(q);
      const content = (res as { content?: { results?: { title: string; url: string | null; snippet: string | null }[] } }).content;
      for (const r of content?.results ?? []) {
        const url = extractKakakuUrlFromUrl(r.url);
        if (!url) continue;
        const text = `${r.title} ${r.snippet ?? ""}`;
        const hit = (jan && textContainsCode(text, jan)) || nameTokens.some((t) => text.toLowerCase().replace(/[\s\-]/g, "").includes(t)) || textContainsCode(text, product.name.split(/\s+/)[0] ?? "");
        if (hit) return url;
      }
    } catch { /* 次のクエリで探す */ }
  }
  return null;
}

async function importKakakuPricesInternal(
  ctx: Ctx,
  product: { id: number; name: string; brand: string | null; janCode?: string | null; modelNumbers?: string | null; manufacturerCodes?: string | null; kakakuUrl?: string | null },
): Promise<{ kakakuUrl: string | null; imported: number; error: string | null; minPrice: number | null; minStore: string | null }> {
  const db = ctx.db<typeof schema>();
  const kakakuUrl = await findKakakuUrl(ctx, product);
  if (!kakakuUrl) return { kakakuUrl: null, imported: 0, error: null, minPrice: null, minStore: null };
  if (kakakuUrl !== (product.kakakuUrl ?? null)) {
    await db.update(schema.products).set({ kakakuUrl }).where(eq(schema.products.id, product.id));
  }
  let shops: KakakuShopPrice[] = [];
  try {
    const html = await fetchKakakuHtml(kakakuUrl);
    shops = parseKakakuShopPrices(html);
  } catch (e) {
    return { kakakuUrl, imported: 0, error: e instanceof Error ? e.message : "価格.comの取得に失敗しました", minPrice: null, minStore: null };
  }
  if (!shops.length) {
    return { kakakuUrl, imported: 0, error: "価格.comのページは見つかりましたが、店舗ごとの価格情報を読み取れませんでした", minPrice: null, minStore: null };
  }
  // 自動管理分（source="kakaku"）だけを最新の掲載内容で置き換える。手入力分には触れない。
  const existing = await db.select().from(schema.offers).where(eq(schema.offers.productId, product.id));
  for (const o of existing) {
    if (o.source === "kakaku") await db.delete(schema.offers).where(eq(schema.offers.id, o.id));
  }
  const now = new Date();
  for (const s of shops) {
    const noteParts = [
      "価格.comから自動取込",
      s.shippingText ? `送料：${s.shippingText}` : "",
      s.stockText ? `在庫・発送：${s.stockText}` : "",
      s.points ? `ポイント：${s.points.toLocaleString("ja-JP")}円相当` : "",
    ].filter(Boolean);
    await db.insert(schema.offers).values({
      productId: product.id,
      store: s.store,
      price: s.price,
      shipping: s.shipping ?? 0,
      points: s.points ?? 0,
      coupon: 0,
      url: s.url,
      note: noteParts.join("／"),
      condition: "new",
      source: "kakaku",
      inStock: s.inStock,
      checkedAt: now,
    });
  }
  const cheapest = shops[0] ?? null;
  return { kakakuUrl, imported: shops.length, error: null, minPrice: cheapest ? cheapest.price + (cheapest.shipping ?? 0) - (cheapest.points ?? 0) : null, minStore: cheapest?.store ?? null };
}

// 識別子（JAN→型番→メーカー型番→商品名）の優先順で複数検索し、重複を除いて候補を集める。
// 識別子が本文に一致した候補を優先し、推論が「別商品」と判定した候補は除外する。
// 新品／中古／オークション・フリマは商品のON/OFF設定に従って別々に検索し、候補ごとに区分を保存する。
// 汎用Web検索のオークション／フリマは定額出品のみ対象：メルカリ等の定額フリマと、ヤフオクの即決価格つき出品だけを残し、
// 入札のみの出品・売り切れ出品は候補にしない（detectListingFormat で判定）。
// 入札のみの出品は、後段のヤフオク検索ページ直接取得でのみ入札出品（is_bid）として収集する。
// 価格.comに掲載がある場合は店舗ごとの価格情報も自動で取り込む（新品ONのとき）。
async function runSearchForProduct(
  ctx: Ctx,
  product: { id: number; name: string; brand: string | null; janCode?: string | null; modelNumbers?: string | null; manufacturerCodes?: string | null; searchNew?: boolean; searchUsed?: boolean; searchMarketplace?: boolean; kakakuUrl?: string | null },
): Promise<{ inserted: number; newInserted: number; usedInserted: number; marketplaceInserted: number; bidInserted: number; kakakuImported: number; kakakuUrl: string | null; minCandidate: { price: number; store: string | null } | null }> {
  const db = ctx.db<typeof schema>();
  const searchNew = product.searchNew !== false;
  const searchUsed = product.searchUsed === true;
  const searchMarketplace = product.searchMarketplace === true;
  const jan = normalizeJan(product.janCode);
  const models = splitCodes(product.modelNumbers);
  const mfrs = splitCodes(product.manufacturerCodes);
  const brandPrefix = product.brand ? product.brand + " " : "";

  type Bucket = { condition: SearchBucketCondition; queries: { q: string; via: string }[] };
  const buckets: Bucket[] = [];
  if (searchNew) {
    const queries: { q: string; via: string }[] = [];
    if (jan) queries.push({ q: `${jan} 価格 購入`, via: `JAN ${jan}` });
    for (const m of models.slice(0, 2)) queries.push({ q: `${brandPrefix}${m} 価格 購入 最安値`, via: `型番 ${m}` });
    for (const m of mfrs.slice(0, 1)) queries.push({ q: `${brandPrefix}${m} 価格`, via: `メーカー型番 ${m}` });
    queries.push({ q: `${brandPrefix}${product.name} 価格 購入 最安値`, via: "商品名" });
    buckets.push({ condition: "new", queries });
  }
  if (searchUsed) {
    const queries: { q: string; via: string }[] = [];
    if (jan) queries.push({ q: `${jan} 中古 価格`, via: `JAN ${jan}（中古）` });
    for (const m of models.slice(0, 1)) queries.push({ q: `${brandPrefix}${m} 中古 価格`, via: `型番 ${m}（中古）` });
    queries.push({ q: `${brandPrefix}${product.name} 中古 価格`, via: "商品名（中古）" });
    // フリマONのときは、フリマ／オークションの出品は専用バケットに寄せる（中古と二重に数えない）
    queries.push(searchMarketplace
      ? { q: `${brandPrefix}${product.name} 中古 楽天中古 中古ショップ ハードオフ`, via: "商品名（中古ショップ）" }
      : { q: `${brandPrefix}${product.name} 中古 メルカリ ヤフオク 楽天中古`, via: "商品名（中古マーケット）" });
    // 中古大手ショップは店舗ごとに個別検索する（2026-11-21 ユーザー指定：じゃんぱら／イオシス／その他大手）。
    // 各ショップの自社ECは直接取得がボット対策で弾かれる（じゃんぱら・イオシスは403、ソフマップはエラー画面、
    // ハードオフ／ブックオフはJS描画）ことを実測したため、店舗名を明示したクエリで店舗ページを狙い、
    // 返ってきた店舗ドメイン／店舗名を中古の根拠（hasUsedShopEvidence）として扱う。
    const shopKeyword = models[0] ?? product.name;
    for (const shop of ["じゃんぱら", "イオシス", "ソフマップ", "ハードオフ", "ブックオフ"]) {
      queries.push({ q: `${brandPrefix}${shopKeyword} ${shop} 中古`, via: `中古ショップ ${shop}` });
    }
    buckets.push({ condition: "used", queries });
  }
  if (searchMarketplace) {
    // オークション／フリマ（定額出品のみ）。入札で価格が決まる出品は対象外なので、
    // クエリ段階でも定額フリマとヤフオク即決に寄せ、判定段階でも入札のみを除外する。
    const queries: { q: string; via: string }[] = [];
    if (jan) queries.push({ q: `${jan} メルカリ`, via: `JAN ${jan}（フリマ）` });
    for (const m of models.slice(0, 1)) queries.push({ q: `${brandPrefix}${m} メルカリ ラクマ`, via: `型番 ${m}（フリマ）` });
    queries.push({ q: `${brandPrefix}${product.name} メルカリ`, via: "商品名（メルカリ）" });
    const compact = compactNameForSearch(product.name);
    if (compact && compact.toLowerCase() !== product.name.toLowerCase()) {
      queries.push({ q: `${brandPrefix}${compact} メルカリ`, via: "短縮名（メルカリ）" });
    }
    queries.push({ q: `${brandPrefix}${product.name} ラクマ PayPayフリマ Yahooフリマ`, via: "商品名（フリマ）" });
    queries.push({ q: `${brandPrefix}${product.name} ヤフオク 即決価格 定額`, via: "商品名（ヤフオク即決）" });
    buckets.push({ condition: "marketplace", queries });
  }
  // バケットをまたいだ重複排除（同じ出品URLを新品／中古／フリマで二重に保存しない）
  const globalSeen = new Set<string>();
  // 過去の調査で保存済みの候補キー（URL優先、無ければタイトル）。再調査で同じ候補を重複保存しないために使う
  const existingFindingRows = await db.select().from(schema.findings).where(eq(schema.findings.productId, product.id));
  const existingFindingKeys = new Set(existingFindingRows.map((f) => (f.url ?? f.title).toLowerCase().trim()));
  const existingFindingByKey = new Map(existingFindingRows.map((f) => [(f.url ?? f.title).toLowerCase().trim(), f]));
  // 既存候補が旧「フリマ状態不明」区分（condition="marketplace"）や区分不明のまま
  // 保存されているフリマ由来の行は、今回の調査の振り分け（新品の根拠があれば新品、
  // 無ければ中古）で重複保存せず既存行の区分を付け替える（付け替え先に合わせて、
  // 同じURLの店舗価格（オファー）も旧区分のままなら一緒に付け替える）。
  const reclassifyExisting = async (
    key: string,
    classified: "new" | "used",
    stateNote: string,
  ): Promise<void> => {
    const existing = existingFindingByKey.get(key);
    if (!existing) return;
    const curCond = (existing as { condition?: string }).condition ?? "unknown";
    const curIsMp = (existing as { isMarketplace?: boolean }).isMarketplace === true;
    if (!(curIsMp && (curCond === "marketplace" || curCond === "unknown"))) return;
    const note = [existing.pointsNote ?? "", stateNote].filter(Boolean).join(" ／ ");
    await db
      .update(schema.findings)
      .set({ condition: classified, isMarketplace: true, pointsNote: note || null })
      .where(eq(schema.findings.id, existing.id));
    existingFindingByKey.set(key, { ...existing, condition: classified, isMarketplace: true, pointsNote: note || null } as typeof existing);
    // 同じURLのオファーが旧「フリマ状態不明」区分のままなら、同じ振り分けで付け替える
    if (existing.url) {
      const offerRows = await db.select().from(schema.offers).where(eq(schema.offers.productId, product.id));
      for (const o of offerRows) {
        const oCond = (o as { condition?: string }).condition ?? "new";
        if (o.url === existing.url && oCond === "marketplace") {
          await db
            .update(schema.offers)
            .set({ condition: classified, isMarketplace: true, checkedAt: new Date() })
            .where(eq(schema.offers.id, o.id));
        }
      }
    }
  };

  let inserted = 0;
  let newInserted = 0;
  let usedInserted = 0;
  // フリマ由来の出品の保存件数（新品／中古の内訳とは別に「うちフリマ由来」として数える）
  let marketplaceInserted = 0;
  // 入札出品の保存件数（区分ではなく属性なので、新品／中古の件数とは別に数える）
  let bidInserted = 0;
  let minCandidate: { price: number; store: string | null } | null = null;
  // 通知判定の主対象：新品→中古の順で最初にONの区分
  // （別区分の価格を主対象の最安と比較して誤通知しないため）
  const primaryCondition: PriceCondition = searchNew ? "new" : "used";
  // フリマだけがONの場合は、フリマ由来の出品が新品／中古どちらに振り分けられても
  // 通知判定の対象にする（振り分け先の区分自体はOFFでも、収集したのはフリマ調査のため）
  const primaryFromMarketplaceOnly = !searchNew && !searchUsed && searchMarketplace;

  for (const bucket of buckets) {
    type R = { title: string; url: string | null; source: string | null; snippet: string | null; via: string };
    const results: R[] = [];
    const seen = new Set<string>();
    // クエリごとに上限（6件）を設けて全クエリから集める。以前はバケット全体で12件に達した時点で
    // 打ち切っていたため、先頭のJANクエリが無関係な結果を12件返しただけで中古／フリマ専用クエリが
    // 一切実行されず、中古・フリマ候補が常に0件になっていた（Mac mini M6で実測）。
    for (const { q, via } of bucket.queries) {
      try {
        const res = await ctx.tool.web_search(q);
        const content = (res as { content?: { results?: Omit<R, "via">[] } }).content;
        let addedForQuery = 0;
        for (const r of content?.results ?? []) {
          if (addedForQuery >= 6) break;
          const key = (r.url ?? r.title).toLowerCase();
          if (seen.has(key) || globalSeen.has(key)) continue;
          seen.add(key);
          globalSeen.add(key);
          results.push({ ...r, via });
          addedForQuery++;
        }
      } catch { /* continue with other queries */ }
    }
    if (!results.length) continue;
    const score = (r: R): number => {
      const text = `${r.title} ${r.snippet ?? ""}`;
      let s = 0;
      if (jan && textContainsCode(text, jan)) s += 100;
      for (const m of models) if (textContainsCode(text, m)) s += 40;
      for (const m of mfrs) if (textContainsCode(text, m)) s += 25;
      if (r.via.startsWith("JAN")) s += 10;
      // 区分に合った実在の出品・販売ページを優先して推論対象に入れる（ニュース記事等に押し出されないように）
      if (bucket.condition === "marketplace" && isMarketplaceUrl(r.url) && !isListingListPage(r.url)) s += 60;
      if (bucket.condition === "used" && (detectConditionFromText(text) === "used" || hasUsedShopEvidence(`${text} ${r.url ?? ""}`))) s += 30;
      return s;
    };
    const ranked = [...results].sort((a, b) => score(b) - score(a)).slice(0, 12);

    type Enriched = { store: string | null; price: number | null; pointsNote: string | null; sameProduct: boolean | null; matchedCode: string | null; condition: PriceCondition | null; listingFormat: ListingFormat };
    const enriched: Enriched[] = ranked.map((r) => {
      const text = `${r.title} ${r.snippet ?? ""}`;
      const matched = jan && textContainsCode(text, jan) ? `JAN ${jan}` : models.find((m) => textContainsCode(text, m)) ? `型番 ${models.find((m) => textContainsCode(text, m))}` : mfrs.find((m) => textContainsCode(text, m)) ? `メーカー型番 ${mfrs.find((m) => textContainsCode(text, m))}` : null;
      return { store: r.source ?? null, price: extractPriceYen(text), pointsNote: extractPointsNote(text), sameProduct: matched ? true : null, matchedCode: matched, condition: detectConditionFromText(text), listingFormat: detectListingFormat(text, r.url) };
    });

    try {
      const schemaForInference = z.object({
        items: z.array(z.object({
          index: z.number().int(),
          store: z.string().nullable(),
          priceYen: z.number().int().nullable(),
          pointsNote: z.string().nullable(),
          isSameProduct: z.boolean().nullable(),
          condition: z.enum(["new", "used"]).nullable(),
          listingFormat: z.enum(["fixed_price", "auction_bid"]).nullable(),
        })),
      });
      const promptLines = ranked.map((r, i) => `[${i}] title: ${r.title}\nurl: ${r.url ?? ""}\nsource: ${r.source ?? ""}\nsnippet: ${(r.snippet ?? "").slice(0, 600)}`).join("\n\n");
      const idDesc = [jan ? `JANコード ${jan}` : "", models.length ? `型番 ${models.join(" / ")}` : "", mfrs.length ? `メーカー型番 ${mfrs.join(" / ")}` : ""].filter(Boolean).join("、");
      const condDesc = bucket.condition === "used" ? "中古品" : bucket.condition === "marketplace" ? "フリマの定額出品" : "新品";
      const out = await ctx.inference.complete(
        `以下は商品「${product.name}」${idDesc ? `（識別子：${idDesc}）` : ""}の${condDesc}を対象としたWeb検索結果です。各結果について、販売店舗名・出品先名（分かる場合）、税込価格（円、日本円の価格が明記されている場合のみ。ドルやユーロはnull）、ポイント還元に関する短いメモ（明記されている場合のみ）、その結果がこの商品そのものかどうか（isSameProduct：型番・JANが一致するか商品名が一致すればtrue、別モデル・別仕様（容量やチップが違う等）・アクセサリのみ・互換品のみならfalse、判断できなければnull。検索結果の一覧ページ・カテゴリページのように複数の商品が並ぶページ、およびスペック比較表・解説・レビュー・ニュース等の記事ページ（販売・出品ページではないもの）は単一の販売候補ではないためfalse）、新品か中古か（condition：本文に中古・ユーズド・リユースとあれば"used"、新品・未使用・未開封とあれば"new"、判断できなければnull。ただしじゃんぱら・ハードオフ・ソフマップ中古・ブックオフなどの中古ショップが販売する商品は「未使用品」でも中古流通のため"used"としてください）、そして出品形式（listingFormat：メルカリ・ラクマ・PayPayフリマ・Yahoo!フリマのような定額販売、またはヤフオクで即決価格が明記されその価格で即購入できる場合は"fixed_price"。価格が入札で決まるオークション形式のみの場合は"auction_bid"。店舗の通常販売で入札の要素が無い場合や判断できない場合はnull）を判定してください。ヤフオクの場合は現在価格（入札額）ではなく即決価格をpriceYenに入れてください（即決価格が無ければnull）。価格が明記されていない場合は推測せずnullにしてください。\n\n${promptLines}`,
        { schema: schemaForInference },
      );
      for (const item of out.items) {
        const target = enriched[item.index];
        if (!target) continue;
        if (item.store) target.store = item.store;
        if (item.priceYen != null && item.priceYen >= 100) target.price = item.priceYen;
        if (item.pointsNote) target.pointsNote = item.pointsNote;
        if (item.isSameProduct != null) target.sameProduct = item.isSameProduct;
        if (item.condition) target.condition = item.condition;
        if (item.listingFormat) {
          // ヤフオクで「即決の根拠なし＝入札のみ」と決定的に判定したものは、推論で覆さない
          const r0 = ranked[item.index];
          const host0 = r0 ? hostOf(r0.url) : "";
          const isAuctionHostBid = !!host0 && hostMatches(host0, AUCTION_HOSTS) && target.listingFormat === "auction_bid";
          if (!isAuctionHostBid) target.listingFormat = item.listingFormat;
        }
      }
    } catch { /* regex fallback already in enriched */ }

    for (let i = 0; i < ranked.length; i++) {
      const r = ranked[i];
      const e = enriched[i];
      if (!r || !e) continue;
      if (e.sameProduct === false) continue; // 別商品と判定された候補は混ぜない
      // 買取価格・買取査定のページは「売ってもらう価格」であって購入できる販売価格ではないため、どの区分でも候補にしない
      if (/買取価格|買取査定|買い取り価格|高価買取/.test(r.title)) continue;
      // スペック比較表などの解説記事も販売・出品ページではないため候補にしない（記事中の価格が候補価格に混ざるのを防ぐ）
      if (/比較表|スペック比較/.test(r.title)) continue;
      const resultKey = (r.url ?? r.title).toLowerCase();
      // フリマ／オークションの出品が新品・中古バケットに混ざったら、フリマONのときは専用バケットに寄せる
      // （ここでは保存せず、後続のフリマバケットで拾えるよう重複排除から外す）
      if (bucket.condition !== "marketplace" && searchMarketplace && isMarketplaceUrl(r.url)) {
        globalSeen.delete(resultKey);
        continue;
      }
      let finalCondition: PriceCondition = e.condition ?? (bucket.condition === "marketplace" ? "used" : bucket.condition);
      // オークション／フリマ由来の定額出品かどうか（表示区分とは別に保持する）
      let isMarketplace = false;
      // 新品／中古への判別の根拠メモ（フリマ由来の出品を付け替えたときに候補へ残す）
      let stateNote = "";
      if (bucket.condition === "marketplace") {
        // ---- 汎用Web検索のオークション／フリマは定額出品のみ対象 ----
        if (e.listingFormat === "auction_bid") continue; // 入札のみの出品は汎用検索では対象外（ヤフオク直接取得で入札出品として収集する）
        if (isSoldOutListing(r.title)) continue; // 売り切れ出品は購入できないため対象外
        if (isListingListPage(r.url)) continue; // 一覧ページは単一の出品ではない（価格が特定できない）ため対象外
        const evidenceText = `${r.title} ${r.snippet ?? ""} ${r.url ?? ""}`;
        // 出品ページ自体がフリマ／オークションのドメインにあること必須にする。
        // 本文に「メルカリ」と書かれているだけの転載・まとめページ（実測：海外の転載サイトが
        // メルカリ出品をコピーして検索結果に出た）は、出品そのものではないため対象にしない。
        if (!isMarketplaceUrl(r.url)) continue;
        if (e.listingFormat === "unknown") continue; // 定額である根拠が無いものは対象にしない
        // フリマは範囲が広いため「この商品の出品である」ことが確認できたものだけを保存する（中古バケットと同じ方針）。
        // 型番トークンが短い商品（例：Mac mini M4 の「M4」）でも拾えるよう、商品名の英数字トークンでも照合する：
        // トークン2件以上の一致に加えて、数字を含む型番系トークンの一致を必須にする（別モデル混入の防止）。
        // 推論が同一商品と判定した場合はそのまま採用する。
        const distinctiveTokens = (product.name.match(/[A-Za-z]{2,}[\d][A-Za-z0-9\-]*(?:\/[A-Za-z0-9]+)?|[A-Za-z]+[\d]{3,}[A-Za-z]*/g) ?? []);
        const plainTokens = [...new Set((product.name.toLowerCase().match(/[a-z][a-z0-9]*|[0-9]+[a-z]+/g) ?? []).filter((t) => t.length >= 2))];
        const tokenHits = plainTokens.filter((t) => textContainsCode(evidenceText, t));
        const digitTokenHit = tokenHits.some((t) => /\d/.test(t));
        const nameHit = !!e.matchedCode || distinctiveTokens.some((t) => textContainsCode(evidenceText, t)) || (tokenHits.length >= 2 && digitTokenHit);
        if (!nameHit && e.sameProduct !== true) continue;
        // 定額出品は状態情報から新品／中古を判別する（推論の判定→本文の決定的判定の順）。
        // 新品と判断できる根拠があるものだけ新品とし、それ以外（中古の根拠があるもの、
        // 状態情報がない／判別できないもの）はすべて中古とする。由来は is_marketplace で保持する。
        isMarketplace = true;
        const classified = e.condition ?? detectConditionFromText(evidenceText);
        if (classified === "new") {
          finalCondition = "new";
          stateNote = "フリマの定額出品を状態で判別：新品";
        } else if (classified === "used") {
          finalCondition = "used";
          stateNote = "フリマの定額出品を状態で判別：中古";
        } else {
          finalCondition = "used";
          stateNote = "フリマの定額出品：新品と判断できる根拠がないため中古として表示";
        }
      } else {
        // 対象OFFの区分は混ぜない（新品検索で見つかった中古、中古検索で見つかった新品）
        if (finalCondition === "used" && !searchUsed) continue;
        if (finalCondition === "new" && !searchNew) continue;
        // 入札のみのオークション出品は、どのバケットでも価格候補にしない（定額の根拠がある場合だけ残す）
        if (e.listingFormat === "auction_bid") continue;
        // 中古バケットで新品と断定された結果は、中古の候補としては扱わない。
        // ただし中古ショップの販売ページ（じゃんぱら等の「未使用品」）は中古流通の商品なので、
        // 中古である根拠がある場合はこの限りではない（下の中古根拠チェックで中古として保存する）。
        if (bucket.condition === "used" && e.condition === "new") {
          const evidenceText = `${r.title} ${r.snippet ?? ""} ${r.url ?? ""}`;
          if (detectConditionFromText(evidenceText) !== "used" && !hasUsedShopEvidence(evidenceText)) continue;
        }
        // 中古バケットでは「この商品の中古である」ことが確認できた候補だけを保存する
        // （中古クエリは範囲が広く、無関係な中古記事などが混ざりやすいため）。
        // 出品・販売ページに型番が書かれていないことも多いため、フリマ区分と同じく
        // 商品名の仕様トークン（チップ・メモリ・容量など2件以上＋数字トークン）でも照合する。
        if (bucket.condition === "used") {
          const text = `${r.title} ${r.snippet ?? ""}`;
          const distinctiveTokens = (product.name.match(/[A-Za-z]{2,}[\d][A-Za-z0-9\-]*(?:\/[A-Za-z0-9]+)?|[A-Za-z]+[\d]{3,}[A-Za-z]*/g) ?? []);
          const plainTokens = [...new Set((product.name.toLowerCase().match(/[a-z][a-z0-9]*|[0-9]+[a-z]+/g) ?? []).filter((t) => t.length >= 2))];
          const tokenHits = plainTokens.filter((t) => textContainsCode(text, t));
          const digitTokenHit = tokenHits.some((t) => /\d/.test(t));
          const nameHit = !!e.matchedCode || distinctiveTokens.some((t) => textContainsCode(text, t)) || (tokenHits.length >= 2 && digitTokenHit);
          if (!nameHit && e.sameProduct !== true) continue;
        }
        // 中古バケットでは「中古である根拠」がある候補だけを中古として保存する
        // （中古クエリに混ざった新品の販売ページを中古と誤表示しないため）
        if (bucket.condition === "used" && e.condition !== "used") {
          const evidenceText = `${r.title} ${r.snippet ?? ""} ${r.url ?? ""}`;
          const usedDomain = /mercari\.com|auctions\.yahoo\.co\.jp|paypayfleamarket|fril\.jp|rakuma|hardoff|janpara|iosys|sofmap|bookoff|chuuko|used/i.test(r.url ?? "");
          if (detectConditionFromText(evidenceText) === "used" || usedDomain || hasUsedShopEvidence(evidenceText)) finalCondition = "used";
          else continue;
        }
      }
      // 新品・中古バケットで見つかった出品でも、出品ページがフリマ／オークションの
      // ドメインにあればフリマ由来として印を付ける（表示OFFで消せるようにするため）
      if (bucket.condition !== "marketplace") isMarketplace = isMarketplaceUrl(r.url);
      // 前回までの調査で保存済みの候補（同じURL／タイトル）は再保存しない
      // （再調査のたびに同じ候補が増殖してリストが長くなっていた）。
      // ただし既存行が旧「フリマ状態不明」区分のままの場合は、重複保存せず
      // 既存行（と同URLのオファー）の区分を今回の振り分けで付け替える。
      const existKey = (r.url ?? r.title).toLowerCase().trim();
      if (existingFindingKeys.has(existKey)) {
        if (isMarketplace) {
          await reclassifyExisting(existKey, finalCondition, stateNote || `フリマの定額出品を状態で判別：${finalCondition === "new" ? "新品" : "中古"}`);
        }
        continue;
      }
      const noteParts = [
        e.pointsNote ?? "",
        stateNote,
        e.matchedCode ? `識別子一致：${e.matchedCode}（${r.via}で検索）` : `検索：${r.via}`,
      ].filter(Boolean);
      await db.insert(schema.findings).values({
        productId: product.id,
        title: r.title.slice(0, 300),
        url: r.url ?? null,
        source: r.source ?? null,
        snippet: (r.snippet ?? "").slice(0, 800) || null,
        store: e.store ?? r.source ?? null,
        price: e.price ?? null,
        condition: finalCondition,
        isMarketplace,
        pointsNote: noteParts.join(" ／ ") || null,
      });
      existingFindingKeys.add(existKey);
      inserted++;
      if (finalCondition === "new") newInserted++;
      else usedInserted++;
      if (isMarketplace) marketplaceInserted++;
      if ((finalCondition === primaryCondition || (primaryFromMarketplaceOnly && bucket.condition === "marketplace")) && e.price != null && (e.matchedCode || e.sameProduct === true || jan == null)) {
        if (minCandidate === null || e.price < minCandidate.price) minCandidate = { price: e.price, store: e.store ?? r.source ?? null };
      }
    }
    if ((bucket.condition === primaryCondition || bucket.condition === "marketplace") && minCandidate === null) {
      for (let i = 0; i < ranked.length; i++) {
        const e = enriched[i]; const r = ranked[i];
        if (!e || !r) continue;
        // フリマバケットの候補は振り分け後の表示区分で主対象と比べる
        // （新品の根拠があれば新品、無ければ中古として通知判定に使う）
        const fc: PriceCondition = bucket.condition === "marketplace"
          ? (e.condition ?? detectConditionFromText(`${r.title} ${r.snippet ?? ""}`) ?? "used")
          : (e.condition ?? (bucket.condition === "used" ? "used" : "new"));
        if (fc !== primaryCondition && !(primaryFromMarketplaceOnly && bucket.condition === "marketplace")) continue;
        if (bucket.condition === "marketplace" && (e.listingFormat === "auction_bid" || isSoldOutListing(r.title) || isListingListPage(r.url) || !isMarketplaceUrl(r.url))) continue;
        if (e.price != null && e.sameProduct !== false) { if (minCandidate === null || e.price < minCandidate.price) minCandidate = { price: e.price, store: e.store ?? r.source ?? null }; }
      }
    }
  }

  // ---- ヤフオクの検索から判別（ヤフオク検索ページ1か所の取得→フリマ／ヤフオクに振り分け） ----
  // 汎用Web検索では個別出品が索引に現れにくいため、フリマONのときはヤフオクの検索
  // ページ1か所だけを直接取得して出品JSONをパースする（Yahoo!フリマのサイトを別に
  // 検索はしない。フリマ出品は同じ結果に混ざって返るものを振り分ける）。
  // Yahoo!フリマ出品は定額価格で、ヤフオクは即決価格がある出品を即決価格で出す（定額出品）。
  // 定額・入札どちらの出品も、状態（検索JSONの itemCondition→タイトル）で新品／中古に
  // 判別して新品／中古の表示区分へ入れる（is_marketplace=true で由来を保持）。
  // 新品と判断できる根拠があるものだけ新品とし、判別できないものはすべて中古とする。
  // 即決価格が無い入札のみの出品は、入札出品（is_bid=true）として現在の入札価格＋
  // 終了日時で出す（定額／入札は区分ではなく出品の属性。即決がある出品は定額として
  // 出し、同じ出品を入札としても重複させない。ユーザー指定 2026-11-21）。
  // 入札出品はこの直接取得から取るのが主で、汎用Web検索からは現在の入札価格と
  // 終了日時が確実に取れないため収集しない。売り切れ出品は対象にしない。
  if (searchMarketplace) {
    const yahooKeywords: string[] = [];
    if (models[0]) yahooKeywords.push(models[0]);
    if (!yahooKeywords.includes(product.name)) yahooKeywords.push(product.name);
    const compactY = compactNameForSearch(product.name);
    if (compactY && !yahooKeywords.includes(compactY) && yahooKeywords.length < 2) yahooKeywords.push(compactY);
    const distinctiveTokens = (product.name.match(/[A-Za-z]{2,}[\d][A-Za-z0-9\-]*(?:\/[A-Za-z0-9]+)?|[A-Za-z]+[\d]{3,}[A-Za-z]*/g) ?? []);
    const plainTokens = [...new Set((product.name.toLowerCase().match(/[a-z][a-z0-9]*|[0-9]+[a-z]+/g) ?? []).filter((t) => t.length >= 2))];
    // チップ名のような短い型番トークン（M6／M4等）は別モデルとの判別に決定的なので強トークンとして扱う。
    // Yahoo検索は緩いマッチで別モデル（M1／M2／旧世代）を大量に返すため、汎用Web検索バケットより
    // 厳しく照合する：強トークン（識別子／型番系トークン／チップ名）の一致が必須で、
    // 商品名にある容量スペック（16GB／256GB等）と矛盾する容量表記があるタイトルは別仕様として除外する。
    const chipTokens = [...new Set((product.name.match(/[A-Za-z]\d(?![\dA-Za-z]|[A-Za-z]{2,})/g) ?? []).map((t) => t.toLowerCase()))];
    const specOf = (s: string): Set<string> => new Set([...s.toLowerCase().matchAll(/(\d+)\s*(gb|tb)/g)].map((mm) => `${mm[1]}${mm[2]}`));
    const productSpecs = specOf(product.name);
    const hasStrongTokens = models.length > 0 || mfrs.length > 0 || !!jan || distinctiveTokens.length > 0 || chipTokens.length > 0;
    const seenYahooIds = new Set<string>();
    let yahooSaved = 0;
    for (const kw of yahooKeywords.slice(0, 2)) {
      if (yahooSaved >= 10) break;
      const items = await fetchYahooSearchItems(kw);
      for (const item of items) {
        if (yahooSaved >= 10) break;
        if (seenYahooIds.has(item.id)) continue;
        seenYahooIds.add(item.id);
        if (isSoldOutListing(item.title)) continue;
        // 価格と形式の振り分け：
        // - Yahoo!フリマ出品：表示価格＝定額価格 → 定額出品
        // - ヤフオクで即決価格あり：即決価格 → 定額出品（入札としては出さない）
        // - ヤフオクで即決価格なし（入札のみ）：現在の入札価格 → 入札出品（is_bid）
        // 定額・入札どちらの出品も状態で新品／中古に判別する：検索データの
        // itemCondition を第一の根拠にし（NEW系＝新品、USED系＝中古。実測で確認済み）、
        // 無ければタイトルの状態表記で判別する。新品と判断できる根拠があるものだけ
        // 新品とし、どちらでも判別できなければすべて中古とする。
        const isBidOnly = !item.isFleamarket && item.buyNowPrice == null;
        const listingPrice = item.isFleamarket
          ? (item.buyNowPrice ?? item.price)
          : isBidOnly
            ? item.price
            : item.buyNowPrice;
        if (listingPrice == null) continue;
        const fromTitle = detectConditionFromText(item.title);
        const classifiedState: "new" | "used" | null =
          conditionFromYahooItemCondition(item.itemCondition) ?? (fromTitle === "new" || fromTitle === "used" ? fromTitle : null);
        const stateBasis = classifiedState == null
          ? null
          : conditionFromYahooItemCondition(item.itemCondition) != null
            ? `ヤフオク検索データの状態（${item.itemCondition}）`
            : "タイトルの状態表記";
        const listingCondition: PriceCondition = classifiedState ?? "used";
        // この商品の出品であることの照合（型番・JAN一致、または仕様トークン2件以上＋数字トークン）
        const matchedCode = jan && textContainsCode(item.title, jan) ? `JAN ${jan}` : models.find((mm) => textContainsCode(item.title, mm)) ? `型番 ${models.find((mm) => textContainsCode(item.title, mm))}` : mfrs.find((mm) => textContainsCode(item.title, mm)) ? `メーカー型番 ${mfrs.find((mm) => textContainsCode(item.title, mm))}` : null;
        const tokenHits = plainTokens.filter((t) => textContainsCode(item.title, t));
        const strongHit = !!matchedCode || distinctiveTokens.some((t) => textContainsCode(item.title, t)) || chipTokens.some((t) => textContainsCode(item.title, t));
        // 商品名に容量スペックがある場合、タイトル側に矛盾する容量（別仕様）があれば除外する
        const titleSpecs = specOf(item.title);
        const specConflict = productSpecs.size > 0 && [...titleSpecs].some((s) => !productSpecs.has(s));
        if (specConflict) continue;
        const nameHit = hasStrongTokens
          ? strongHit && (!!matchedCode || tokenHits.length >= 2)
          : tokenHits.length >= 2 && tokenHits.some((t) => /\d/.test(t));
        if (!nameHit) continue;
        const url = yahooItemUrl(item);
        const yahooKey = url.toLowerCase().trim();
        const store = item.isFleamarket ? "Yahoo!フリマ" : "ヤフオク";
        // 入札価格は終了まで変動するため、終了日時も一緒に保存する（表示側で併記する）
        const parsedEnd = item.endTime ? new Date(item.endTime) : null;
        const endsAt = parsedEnd && Number.isFinite(parsedEnd.getTime()) ? parsedEnd : null;
        if (existingFindingKeys.has(yahooKey)) {
          // 保存済みの同じ出品は重複保存しない。ただしヤフオク由来の既存行は、今回の
          // 取得内容で最新化する：入札価格・終了日時は変動する値であり、区分も今回の
          // 振り分け（新品の根拠があれば新品、無ければ中古）で付け替える（旧
          // 「フリマ状態不明」区分で保存された行もここで新しい分け方に寄せる）。
          // 同じURLの店舗価格（オファー）が旧区分のままなら、区分だけ一緒に付け替える。
          const existing = existingFindingByKey.get(yahooKey);
          if (existing && existing.id > 0 && (existing as { isMarketplace?: boolean }).isMarketplace === true) {
            const stateNote = classifiedState != null
              ? `状態で判別：${classifiedState === "new" ? "新品" : "中古"}（${stateBasis ?? "状態情報"}）`
              : "新品と判断できる根拠がないため中古として表示";
            const prevNote = existing.pointsNote ?? "";
            await db
              .update(schema.findings)
              .set({
                price: listingPrice,
                condition: listingCondition,
                isMarketplace: true,
                isBid: isBidOnly,
                endsAt,
                ...(!prevNote.includes("状態で判別") && !prevNote.includes("中古として表示")
                  ? { pointsNote: [prevNote, stateNote].filter(Boolean).join(" ／ ") || null }
                  : {}),
              })
              .where(eq(schema.findings.id, existing.id));
            existingFindingByKey.set(yahooKey, { ...existing, price: listingPrice, condition: listingCondition, isMarketplace: true, isBid: isBidOnly, endsAt } as typeof existing);
            const offerRows = await db.select().from(schema.offers).where(eq(schema.offers.productId, product.id));
            for (const o of offerRows) {
              const oCond = (o as { condition?: string }).condition ?? "new";
              if (o.url === url && oCond === "marketplace") {
                await db
                  .update(schema.offers)
                  .set({ condition: listingCondition, isMarketplace: true, checkedAt: new Date() })
                  .where(eq(schema.offers.id, o.id));
              }
            }
          }
          continue;
        }
        const noteParts = isBidOnly
          ? [
              "現在の入札価格（終了まで変動します）",
              classifiedState != null
                ? `状態で判別：${classifiedState === "new" ? "新品" : "中古"}（${stateBasis ?? "状態情報"}）`
                : "新品と判断できる根拠がないため中古として表示",
              // 候補の注記はユーザー指定の表記に統一する（2026-11-21）
              "ヤフオクの検索から判別（ヤフオク出品・入札価格）",
              matchedCode ? `識別子一致：${matchedCode}（ヤフオクの検索から判別）` : "検索：ヤフオクの検索から判別",
            ]
          : [
              classifiedState != null
                ? `状態で判別：${classifiedState === "new" ? "新品" : "中古"}（${stateBasis ?? "状態情報"}）`
                : "新品と判断できる根拠がないため中古として表示",
              // 取得経路はヤフオクの検索ページ1か所だけ。その取得結果からヤフオク出品と
              // Yahoo!フリマ出品を判別して振り分ける、という現状を表す短い表記
              // 「ヤフオクの検索から判別」に統一する（ユーザー指定 2026-11-21）。
              // 「フリマの個別検索」「ヤフオクの個別検索」のように別々検索と読める表記は使わない。
              item.isFleamarket
                ? "ヤフオクの検索から判別（Yahoo!フリマ出品）"
                : "ヤフオクの検索から判別（ヤフオク出品・即決価格）",
              matchedCode ? `識別子一致：${matchedCode}（ヤフオクの検索から判別）` : "検索：ヤフオクの検索から判別",
            ];
        await db.insert(schema.findings).values({
          productId: product.id,
          title: item.title.slice(0, 300),
          url,
          source: store,
          snippet: null,
          store,
          price: listingPrice,
          condition: listingCondition,
          // ヤフオク／Yahoo!フリマの出品はすべてフリマ由来（定額・入札とも）
          isMarketplace: true,
          isBid: isBidOnly,
          pointsNote: noteParts.join(" ／ "),
          endsAt,
        });
        existingFindingKeys.add(yahooKey);
        existingFindingByKey.set(yahooKey, { id: -1, productId: product.id, title: item.title.slice(0, 300), url, source: store, snippet: null, store, price: listingPrice, condition: listingCondition, isMarketplace: true, isBid: isBidOnly, pointsNote: noteParts.join(" ／ "), endsAt, foundAt: new Date() } as (typeof existingFindingRows)[number]);
        inserted++;
        if (listingCondition === "new") newInserted++;
        else usedInserted++;
        marketplaceInserted++;
        if (isBidOnly) bidInserted++;
        yahooSaved++;
        // 通知判定は振り分け後の表示区分が主対象のときだけ使う（入札価格は変動するため使わない）
        if (!isBidOnly && (listingCondition === primaryCondition || primaryFromMarketplaceOnly) && (minCandidate === null || listingPrice < minCandidate.price)) {
          minCandidate = { price: listingPrice, store };
        }
      }
    }
  }

  // 価格.comの価格情報の自動取込（掲載は新品対象。新品ONのときだけ自動実行する）
  let kakakuImported = 0;
  let kakakuUrl: string | null = product.kakakuUrl ?? null;
  if (searchNew) {
    const k = await importKakakuPricesInternal(ctx, product);
    kakakuImported = k.imported;
    kakakuUrl = k.kakakuUrl ?? kakakuUrl;
    if (k.minPrice != null && primaryCondition === "new") {
      if (minCandidate === null || k.minPrice < minCandidate.price) minCandidate = { price: k.minPrice, store: k.minStore };
    }
  }

  const all = await db.select().from(schema.findings).where(eq(schema.findings.productId, product.id)).orderBy(desc(schema.findings.id));
  // 過去の重複保存分（同じURL／タイトルの候補が複数行ある状態）を最新1件だけ残して整理する
  const keptKeys = new Set<string>();
  const deduped: typeof all = [];
  for (const f of all) {
    const k = (f.url ?? f.title).toLowerCase().trim();
    if (keptKeys.has(k)) {
      await db.delete(schema.findings).where(eq(schema.findings.id, f.id));
    } else {
      keptKeys.add(k);
      deduped.push(f);
    }
  }
  if (deduped.length > 60) {
    for (const old of deduped.slice(60)) await db.delete(schema.findings).where(eq(schema.findings.id, old.id));
  }
  await db.update(schema.products).set({
    lastCheckedAt: new Date(), updatedAt: new Date(),
    ...(minCandidate ? { lastCandidatePrice: minCandidate.price } : {}),
  }).where(eq(schema.products.id, product.id));
  await snapshotProduct(ctx, product.id);
  return { inserted, newInserted, usedInserted, marketplaceInserted, bidInserted, kakakuImported, kakakuUrl, minCandidate };
}

// ---------- shared response shapes ----------

const offerShape = z.object({
  id: z.number(),
  productId: z.number(),
  store: z.string(),
  price: z.number(),
  shipping: z.number(),
  points: z.number(),
  coupon: z.number(),
  effectivePrice: z.number(),
  url: z.string().nullable(),
  note: z.string().nullable(),
  condition: z.string(),
  isMarketplace: z.boolean(),
  isBid: z.boolean(),
  source: z.string(),
  inStock: z.boolean(),
  endsAt: z.string().nullable(),
  checkedAt: z.string(),
});

const findingShape = z.object({
  id: z.number(),
  productId: z.number(),
  title: z.string(),
  url: z.string().nullable(),
  source: z.string().nullable(),
  snippet: z.string().nullable(),
  store: z.string().nullable(),
  price: z.number().nullable(),
  condition: z.string(),
  isMarketplace: z.boolean(),
  isBid: z.boolean(),
  pointsNote: z.string().nullable(),
  endsAt: z.string().nullable(),
  foundAt: z.string(),
});

const historyShape = z.object({
  id: z.number(),
  bestEffectivePrice: z.number().nullable(),
  bestStore: z.string().nullable(),
  bestNewEffectivePrice: z.number().nullable(),
  bestNewStore: z.string().nullable(),
  bestUsedEffectivePrice: z.number().nullable(),
  bestUsedStore: z.string().nullable(),
  bestMarketplaceEffectivePrice: z.number().nullable(),
  bestMarketplaceStore: z.string().nullable(),
  bestAuctionEffectivePrice: z.number().nullable(),
  bestAuctionStore: z.string().nullable(),
  recordedDate: z.string(),
  recordedAt: z.string(),
});

const notificationShape = z.object({
  id: z.number(),
  productId: z.number(),
  productName: z.string(),
  type: z.string(),
  title: z.string(),
  message: z.string(),
  price: z.number().nullable(),
  previousPrice: z.number().nullable(),
  store: z.string().nullable(),
  pageWatchId: z.number().nullable(),
  isRead: z.boolean(),
  createdAt: z.string(),
});

const pageWatchCheckShape = z.object({
  id: z.number(),
  pageWatchId: z.number(),
  status: z.string(),
  hash: z.string().nullable(),
  snippet: z.string().nullable(),
  focusSnippet: z.string().nullable(),
  prevFocusSnippet: z.string().nullable(),
  diffAdded: z.array(z.string()),
  diffRemoved: z.array(z.string()),
  screenshotUrl: z.string().nullable(),
  matchedKeywords: z.string().nullable(),
  error: z.string().nullable(),
  checkedAt: z.string(),
});

const pageWatchShape = z.object({
  id: z.number(),
  productId: z.number(),
  productName: z.string(),
  productStatus: z.string(),
  label: z.string(),
  url: z.string(),
  includeKeywords: z.string().nullable(),
  excludeKeywords: z.string().nullable(),
  enabled: z.boolean(),
  intervalMinutes: z.number(),
  notifyEnabled: z.boolean(),
  notifyOnInStock: z.boolean(),
  notifyOnAnyChange: z.boolean(),
  autoFocus: z.boolean(),
  focusSnippet: z.string().nullable(),
  focusLabel: z.string().nullable(),
  screenshotUrl: z.string().nullable(),
  lastHash: z.string().nullable(),
  lastTextSnippet: z.string().nullable(),
  lastStatus: z.string(),
  lastMatchedKeywords: z.string().nullable(),
  lastError: z.string().nullable(),
  lastCheckedAt: z.string().nullable(),
  lastChangedAt: z.string().nullable(),
  nextCheckAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  checks: z.array(pageWatchCheckShape),
});

const productShape = z.object({
  id: z.number(),
  name: z.string(),
  category: z.string(),
  brand: z.string().nullable(),
  janCode: z.string().nullable(),
  modelNumbers: z.string().nullable(),
  manufacturerCodes: z.string().nullable(),
  targetPrice: z.number().nullable(),
  memo: z.string().nullable(),
  imageUrl: z.string().nullable(),
  status: z.string(),
  searchNew: z.boolean(),
  searchUsed: z.boolean(),
  searchMarketplace: z.boolean(),
  kakakuUrl: z.string().nullable(),
  watch: z.boolean(),
  watchIntervalMinutes: z.number(),
  notifyEnabled: z.boolean(),
  notifyOnTarget: z.boolean(),
  notifyOnPriceDrop: z.boolean(),
  notifyDropAmount: z.number().nullable(),
  notifyDropPercent: z.number().nullable(),
  lastCandidatePrice: z.number().nullable(),
  nextCheckAt: z.string().nullable(),
  lastCheckedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  bestEffectivePrice: z.number().nullable(),
  bestStore: z.string().nullable(),
  bestNewEffectivePrice: z.number().nullable(),
  bestNewStore: z.string().nullable(),
  bestUsedEffectivePrice: z.number().nullable(),
  bestUsedStore: z.string().nullable(),
  bestMarketplaceEffectivePrice: z.number().nullable(),
  bestMarketplaceStore: z.string().nullable(),
  bestAuctionEffectivePrice: z.number().nullable(),
  bestAuctionStore: z.string().nullable(),
  offers: z.array(offerShape),
  findings: z.array(findingShape),
  history: z.array(historyShape),
});

async function loadProducts(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const prods = await db
    .select()
    .from(schema.products)
    .orderBy(desc(schema.products.updatedAt));
  const allOffers = await db.select().from(schema.offers).orderBy(asc(schema.offers.id));
  const allFindings = await db
    .select()
    .from(schema.findings)
    .orderBy(desc(schema.findings.id));
  const allHistory = await db
    .select()
    .from(schema.priceHistory)
    .orderBy(asc(schema.priceHistory.id));

  return prods.map((p) => {
    const offers = allOffers
      .filter((o) => o.productId === p.id)
      .map((o) => ({
        id: o.id,
        productId: o.productId,
        store: o.store,
        price: o.price,
        shipping: o.shipping,
        points: o.points,
        coupon: o.coupon,
        effectivePrice: effective(o),
        url: o.url,
        note: o.note,
        // 旧「フリマ状態不明」区分（condition="marketplace"）が残っている行は中古として返す
        // （区分は廃止済み。移行で付け替え済みだが、取りこぼしがあっても画面に出さない）
        condition: ((o as { condition?: string }).condition ?? "new") === "marketplace" ? "used" : ((o as { condition?: string }).condition ?? "new"),
        // フリマ由来フラグ（旧データは condition="marketplace" からも由来とみなす）
        isMarketplace: (o as { isMarketplace?: boolean }).isMarketplace === true || ((o as { condition?: string }).condition ?? "new") === "marketplace",
        // 入札形式かどうか（定額／入札は区分ではなく出品の属性）
        isBid: (o as { isBid?: boolean }).isBid === true,
        source: (o as { source?: string }).source ?? "manual",
        inStock: o.inStock,
        endsAt: o.endsAt ? o.endsAt.toISOString() : null,
        checkedAt: o.checkedAt.toISOString(),
      }))
      .sort((a, b) => {
        if (a.inStock !== b.inStock) return a.inStock ? -1 : 1;
        return a.effectivePrice - b.effectivePrice;
      });
    const searchNew = (p as { searchNew?: boolean }).searchNew !== false;
    const searchUsed = (p as { searchUsed?: boolean }).searchUsed === true;
    const searchMarketplace = (p as { searchMarketplace?: boolean }).searchMarketplace === true;
    // 調査ON/OFFの対応は「由来」で決める：フリマ由来の出品（新品／中古に判別済みの
    // 定額・入札出品を含む）はフリマ調査の設定に、通常の店舗価格は新品／中古の設定に従う。
    // 最安の数字は定額出品だけから計算する（入札価格は詳細表示のみ）。
    const fixedOffers = offers.filter((o) => !o.isBid);
    const bestPool = (searchNew || searchUsed || searchMarketplace)
      ? fixedOffers.filter((o) => (o.isMarketplace ? searchMarketplace : o.condition === "used" ? searchUsed : searchNew))
      : fixedOffers;
    const best = bestPool.find((o) => o.inStock) ?? bestPool[0] ?? null;
    const bestNew = fixedOffers.filter((o) => o.condition === "new").find((o) => o.inStock) ?? fixedOffers.filter((o) => o.condition === "new")[0] ?? null;
    const bestUsed = fixedOffers.filter((o) => o.condition === "used").find((o) => o.inStock) ?? fixedOffers.filter((o) => o.condition === "used")[0] ?? null;
    // 入札の最安（参考値・詳細表示用。旧「オークション（入札）」区分の互換フィールドに返す）
    const bidOffers = offers.filter((o) => o.isBid);
    const bestAuction = bidOffers.find((o) => o.inStock) ?? bidOffers[0] ?? null;
    const nextCheckAt = !p.watch
      ? null
      : p.lastCheckedAt
        ? new Date(p.lastCheckedAt.getTime() + p.watchIntervalMinutes * 60_000).toISOString()
        : new Date().toISOString();
    return {
      id: p.id,
      name: p.name,
      category: p.category,
      brand: p.brand,
      janCode: p.janCode ?? null,
      modelNumbers: p.modelNumbers ?? null,
      manufacturerCodes: p.manufacturerCodes ?? null,
      targetPrice: p.targetPrice,
      memo: p.memo,
      imageUrl: p.imageUrl,
      status: p.status,
      searchNew,
      searchUsed,
      searchMarketplace,
      kakakuUrl: (p as { kakakuUrl?: string | null }).kakakuUrl ?? null,
      watch: p.watch,
      watchIntervalMinutes: p.watchIntervalMinutes,
      notifyEnabled: p.notifyEnabled,
      notifyOnTarget: p.notifyOnTarget,
      notifyOnPriceDrop: p.notifyOnPriceDrop,
      notifyDropAmount: p.notifyDropAmount,
      notifyDropPercent: p.notifyDropPercent,
      lastCandidatePrice: p.lastCandidatePrice,
      nextCheckAt,
      lastCheckedAt: p.lastCheckedAt ? p.lastCheckedAt.toISOString() : null,
      createdAt: p.createdAt.toISOString(),
      updatedAt: p.updatedAt.toISOString(),
      bestEffectivePrice: best ? best.effectivePrice : null,
      bestStore: best ? best.store : null,
      bestNewEffectivePrice: bestNew ? bestNew.effectivePrice : null,
      bestNewStore: bestNew ? bestNew.store : null,
      bestUsedEffectivePrice: bestUsed ? bestUsed.effectivePrice : null,
      bestUsedStore: bestUsed ? bestUsed.store : null,
      bestMarketplaceEffectivePrice: null,
      bestMarketplaceStore: null,
      bestAuctionEffectivePrice: bestAuction ? bestAuction.effectivePrice : null,
      bestAuctionStore: bestAuction ? bestAuction.store : null,
      offers,
      findings: allFindings
        .filter((f) => f.productId === p.id)
        .slice(0, 60)
        .map((f) => ({
          id: f.id,
          productId: f.productId,
          title: f.title,
          url: f.url,
          source: f.source,
          snippet: f.snippet,
          store: f.store,
          price: f.price,
          // 旧「フリマ状態不明」区分が残っている行は中古として返す（offers と同じ）
          condition: ((f as { condition?: string }).condition ?? "unknown") === "marketplace" ? "used" : ((f as { condition?: string }).condition ?? "unknown"),
          isMarketplace: (f as { isMarketplace?: boolean }).isMarketplace === true || ((f as { condition?: string }).condition ?? "unknown") === "marketplace",
          isBid: (f as { isBid?: boolean }).isBid === true,
          pointsNote: f.pointsNote,
          endsAt: f.endsAt ? f.endsAt.toISOString() : null,
          foundAt: f.foundAt.toISOString(),
        })),
      history: allHistory
        .filter((h) => h.productId === p.id)
        .slice(-30)
        .map((h) => ({
          id: h.id,
          bestEffectivePrice: h.bestEffectivePrice,
          bestStore: h.bestStore,
          bestNewEffectivePrice: (h as { bestNewEffectivePrice?: number | null }).bestNewEffectivePrice ?? null,
          bestNewStore: (h as { bestNewStore?: string | null }).bestNewStore ?? null,
          bestUsedEffectivePrice: (h as { bestUsedEffectivePrice?: number | null }).bestUsedEffectivePrice ?? null,
          bestUsedStore: (h as { bestUsedStore?: string | null }).bestUsedStore ?? null,
          bestMarketplaceEffectivePrice: (h as { bestMarketplaceEffectivePrice?: number | null }).bestMarketplaceEffectivePrice ?? null,
          bestMarketplaceStore: (h as { bestMarketplaceStore?: string | null }).bestMarketplaceStore ?? null,
          bestAuctionEffectivePrice: (h as { bestAuctionEffectivePrice?: number | null }).bestAuctionEffectivePrice ?? null,
          bestAuctionStore: (h as { bestAuctionStore?: string | null }).bestAuctionStore ?? null,
          recordedDate: h.recordedDate,
          recordedAt: h.recordedAt.toISOString(),
        })),
    };
  });
}

async function loadNotifications(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.notifications)
    .orderBy(desc(schema.notifications.id));
  const prods = await db.select().from(schema.products);
  const nameById = new Map(prods.map((p) => [p.id, p.name]));
  return rows.slice(0, 30).map((n) => ({
    id: n.id,
    productId: n.productId,
    productName: nameById.get(n.productId) ?? "（削除された商品）",
    type: n.type as string,
    title: n.title,
    message: n.message,
    price: n.price,
    previousPrice: n.previousPrice,
    store: n.store,
    pageWatchId: (n as { pageWatchId?: number | null }).pageWatchId ?? null,
    isRead: n.isRead,
    createdAt: n.createdAt.toISOString(),
  }));
}

async function loadPageWatches(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const watches = await db
    .select()
    .from(schema.pageWatches)
    .orderBy(desc(schema.pageWatches.updatedAt));
  const prods = await db.select().from(schema.products);
  const nameById = new Map(prods.map((p) => [p.id, p.name]));
  const statusById = new Map(prods.map((p) => [p.id, p.status as string]));
  const allChecks = await db
    .select()
    .from(schema.pageWatchChecks)
    .orderBy(desc(schema.pageWatchChecks.id));
  const parseDiff = (raw: string | null): string[] => {
    if (!raw) return [];
    try {
      const v: unknown = JSON.parse(raw);
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
    } catch {
      return [];
    }
  };
  const watchesWithShots = await Promise.all(
    watches.map(async (w) => ({
      watch: w,
      screenshotUrl: await screenshotUrl(ctx, w.lastScreenshotKey),
      checkShots: new Map(
        await Promise.all(
          allChecks
            .filter((c) => c.pageWatchId === w.id)
            .slice(0, 10)
            .map(async (c) => [c.id, await screenshotUrl(ctx, c.screenshotKey)] as const),
        ),
      ),
    })),
  );
  return watchesWithShots.map(({ watch: w, screenshotUrl: watchShot, checkShots }) => {
    const nextCheckAt = !w.enabled
      ? null
      : w.lastCheckedAt
        ? new Date(w.lastCheckedAt.getTime() + w.intervalMinutes * 60_000).toISOString()
        : new Date().toISOString();
    return {
      id: w.id,
      productId: w.productId,
      productName: nameById.get(w.productId) ?? "（削除された商品）",
      productStatus: statusById.get(w.productId) ?? "active",
      label: w.label,
      url: w.url,
      includeKeywords: w.includeKeywords,
      excludeKeywords: w.excludeKeywords,
      enabled: w.enabled,
      intervalMinutes: w.intervalMinutes,
      notifyEnabled: w.notifyEnabled,
      notifyOnInStock: w.notifyOnInStock,
      notifyOnAnyChange: w.notifyOnAnyChange,
      autoFocus: w.autoFocus,
      focusSnippet: w.focusSnippet,
      focusLabel: w.focusLabel,
      screenshotUrl: watchShot,
      lastHash: w.lastHash,
      lastTextSnippet: w.lastTextSnippet,
      lastStatus: w.lastStatus as string,
      lastMatchedKeywords: w.lastMatchedKeywords,
      lastError: w.lastError,
      lastCheckedAt: w.lastCheckedAt ? w.lastCheckedAt.toISOString() : null,
      lastChangedAt: w.lastChangedAt ? w.lastChangedAt.toISOString() : null,
      nextCheckAt,
      createdAt: w.createdAt.toISOString(),
      updatedAt: w.updatedAt.toISOString(),
      checks: allChecks
        .filter((c) => c.pageWatchId === w.id)
        .slice(0, 10)
        .map((c) => ({
          id: c.id,
          pageWatchId: c.pageWatchId,
          status: c.status,
          hash: c.hash,
          snippet: c.snippet,
          focusSnippet: c.focusSnippet,
          prevFocusSnippet: c.prevFocusSnippet,
          diffAdded: parseDiff(c.diffAdded),
          diffRemoved: parseDiff(c.diffRemoved),
          screenshotUrl: checkShots.get(c.id) ?? null,
          matchedKeywords: c.matchedKeywords,
          error: c.error,
          checkedAt: c.checkedAt.toISOString(),
        })),
    };
  });
}

const okResponse = z.object({ ok: z.literal(true) });

export const Actions = {
  listProducts: defineAction({
    description: "登録商品・店舗オファー・Web調査結果・価格履歴・通知・入荷ページ監視をすべて返す。",
    request: z.object({}),
    response: z.object({
      products: z.array(productShape),
      notifications: z.array(notificationShape),
      unreadNotifications: z.number(),
      pageWatches: z.array(pageWatchShape),
      // 有効な利用者タイムゾーン（IANA名）。クライアントは時刻表示・入力変換を
      // このタイムゾーン基準で行う。未保存の場合はフォールバック値が入る。
      userTimezone: z.string(),
    }),
    async handler(ctx) {
      const products = await loadProducts(ctx);
      const notifications = await loadNotifications(ctx);
      const pageWatches = await loadPageWatches(ctx);
      const userTimezone = await loadUserTimeZone(ctx);
      return {
        products,
        notifications,
        unreadNotifications: notifications.filter((n) => !n.isRead).length,
        pageWatches,
        userTimezone,
      };
    },
  }),

  setUserTimezone: defineAction({
    description: "利用者のタイムゾーン（IANA名）をスペース内の設定に保存する。日付境界と画面の時刻表示の基準になる。",
    request: z.object({
      timezone: z.string().trim().min(1).max(100),
    }),
    response: z.object({ ok: z.literal(true), userTimezone: z.string() }),
    async handler(ctx, args): Promise<{ ok: true; userTimezone: string }> {
      const tz = args.timezone.trim();
      if (!isValidTimeZone(tz)) {
        throw new Error(`タイムゾーン「${tz}」は有効なIANA名ではありません（例：Asia/Tokyo）`);
      }
      const db = ctx.db<typeof schema>();
      await db
        .insert(schema.appSettings)
        .values({ key: USER_TIMEZONE_SETTING_KEY, value: tz, updatedAt: new Date() })
        .onConflictDoUpdate({
          target: schema.appSettings.key,
          set: { value: tz, updatedAt: new Date() },
        });
      ctx.invalidateQueries();
      return { ok: true as const, userTimezone: tz };
    },
  }),

  createProduct: defineAction({
    description: "商品を新規登録する。JAN・型番は任意で、未入力なら商品名からWebで自動取得して補完する。登録時点で価格調査と入荷チェックも設定できる。",
    request: z.object({
      name: z.string().trim().min(1).max(200),
      category: z.string().trim().max(60).default("その他"),
      brand: z.string().trim().max(100).optional(),
      // 商品コード・型番はすべて任意。未入力・一部入力でも登録でき、autoLookupIdentifiers=true（既定）なら不足分をWebから自動取得して補完する。
      janCode: z.string().trim().max(40).nullable().optional(),
      modelNumbers: z.string().trim().max(500).nullable().optional(),
      manufacturerCodes: z.string().trim().max(500).nullable().optional(),
      autoLookupIdentifiers: z.boolean().default(true),
      targetPrice: z.number().int().min(0).max(100_000_000).nullable().optional(),
      memo: z.string().trim().max(1000).optional(),
      imageUrl: z.string().trim().max(1000).optional(),
      status: z.enum(["active", "archived"]).default("active"),
      // 調査対象のON/OFF：新品・中古・オークション/フリマ（定額出品のみ）をそれぞれ選べる
      searchNew: z.boolean().default(true),
      searchUsed: z.boolean().default(false),
      searchMarketplace: z.boolean().default(false),
      kakakuUrl: z.string().trim().max(2000).nullable().optional(),
      watch: z.boolean().default(false),
      watchIntervalMinutes: z
        .number()
        .int()
        .refine((v) => (WATCH_INTERVAL_MINUTES as readonly number[]).includes(v), {
          message: "監視間隔は 10分・30分・1時間・3時間・6時間・12時間・24時間・3日・1週間から選んでください",
        })
        .default(1440),
      notifyEnabled: z.boolean().default(true),
      notifyOnTarget: z.boolean().default(true),
      notifyOnPriceDrop: z.boolean().default(true),
      notifyDropAmount: z.number().int().min(100).max(100_000_000).nullable().optional(),
      notifyDropPercent: z.number().int().min(1).max(90).nullable().optional(),
      // 登録時点の入荷チェック（任意）。stockIntervalMinutes=0 は無効。
      stockUrl: z.string().trim().max(2000).optional(),
      stockLabel: z.string().trim().max(120).optional(),
      stockIntervalMinutes: z
        .number()
        .int()
        .refine((v) => isIntervalOrDisabled(v), {
          message: "入荷チェック間隔は 無効・10分・30分・1時間・3時間・6時間・12時間・24時間・3日・1週間から選んでください",
        })
        .optional(),
    }),
    response: z.object({ id: z.number(), pageWatchId: z.number().nullable(), autoFilled: z.object({ janCode: z.string().nullable(), modelNumbers: z.string().nullable(), manufacturerCodes: z.string().nullable() }) }),
    async handler(ctx, args): Promise<{ id: number; pageWatchId: number | null; autoFilled: { janCode: string | null; modelNumbers: string | null; manufacturerCodes: string | null } }> {
      const db = ctx.db<typeof schema>();
      const stockUrl = args.stockUrl?.trim() ?? "";
      const stockInterval = args.stockIntervalMinutes;
      if (stockInterval != null && stockInterval > 0 && !stockUrl) {
        throw new Error("入荷チェックを有効にする場合は、監視する商品ページのURLを入力してください（または間隔を「無効」にしてください）");
      }
      if (stockUrl) assertHttpUrl(stockUrl);
      // 識別子の正規化（入力がある場合のみ検証。JANの桁数・チェックディジットが違う場合はエラーで知らせる）
      let janCode = assertJanIfPresent(args.janCode);
      let modelNumbers = normalizeCodeList(args.modelNumbers);
      let manufacturerCodes = normalizeCodeList(args.manufacturerCodes);
      const autoFilled = { janCode: null as string | null, modelNumbers: null as string | null, manufacturerCodes: null as string | null };
      // 未入力・一部入力なら、登録時に自動取得して不足分だけ補完する（失敗しても登録は止めない）
      if (args.autoLookupIdentifiers && (!janCode || !modelNumbers || !manufacturerCodes)) {
        try {
          const found = await lookupIdentifiersInternal(ctx, { name: args.name, brand: args.brand || null, knownJan: janCode, knownModels: modelNumbers });
          if (!janCode && found.janCode) { janCode = found.janCode; autoFilled.janCode = found.janCode; }
          if (!modelNumbers && found.modelNumbers) { modelNumbers = found.modelNumbers; autoFilled.modelNumbers = found.modelNumbers; }
          else if (modelNumbers && found.modelNumbers) {
            const merged = normalizeCodeList([modelNumbers, found.modelNumbers].join(", "));
            if (merged !== modelNumbers) { modelNumbers = merged; autoFilled.modelNumbers = merged; }
          }
          if (!manufacturerCodes && found.manufacturerCodes) { manufacturerCodes = found.manufacturerCodes; autoFilled.manufacturerCodes = found.manufacturerCodes; }
        } catch { /* 自動取得できなくても登録は続行する */ }
      }
      const rows = await db
        .insert(schema.products)
        .values({
          name: args.name,
          category: args.category || "その他",
          brand: args.brand || null,
          janCode,
          modelNumbers,
          manufacturerCodes,
          targetPrice: args.targetPrice ?? null,
          memo: args.memo || null,
          imageUrl: args.imageUrl || null,
          status: args.status,
          searchNew: args.searchNew,
          searchUsed: args.searchUsed,
          searchMarketplace: args.searchMarketplace,
          kakakuUrl: args.kakakuUrl ? normalizeKakakuUrl(args.kakakuUrl) : null,
          watch: args.watch,
          watchIntervalMinutes: args.watchIntervalMinutes,
          notifyEnabled: args.notifyEnabled,
          notifyOnTarget: args.notifyOnTarget,
          notifyOnPriceDrop: args.notifyOnPriceDrop,
          notifyDropAmount: args.notifyDropAmount ?? null,
          notifyDropPercent: args.notifyDropPercent ?? null,
        })
        .returning({ id: schema.products.id });
      const row = rows[0];
      if (!row) throw new Error("商品の登録に失敗しました");
      let pageWatchId: number | null = null;
      if (stockUrl) {
        const enabled = stockInterval == null ? true : stockInterval !== 0;
        const intervalMinutes = stockInterval != null && stockInterval > 0 ? stockInterval : 30;
        const pwRows = await db
          .insert(schema.pageWatches)
          .values({
            productId: row.id,
            label: args.stockLabel?.trim() || defaultStockLabel(stockUrl),
            url: stockUrl,
            includeKeywords: null,
            excludeKeywords: null,
            enabled,
            intervalMinutes,
            notifyEnabled: true,
            notifyOnInStock: true,
            notifyOnAnyChange: false,
            autoFocus: true,
          })
          .returning({ id: schema.pageWatches.id });
        pageWatchId = pwRows[0]?.id ?? null;
      }
      ctx.invalidateQueries();
      return { id: row.id, pageWatchId, autoFilled };
    },
  }),

  updateProduct: defineAction({
    description: "登録商品の情報を更新する。価格調査と代表の入荷チェックはそれぞれ間隔指定または無効（stockIntervalMinutes=0／価格はwatch=false）を選べる。入荷フィールドを渡すと代表の入荷監視を作成・更新・削除する。",
    request: z.object({
      id: z.number().int().positive(),
      name: z.string().trim().min(1).max(200).optional(),
      category: z.string().trim().max(60).optional(),
      brand: z.string().trim().max(100).nullable().optional(),
      janCode: z.string().trim().max(40).nullable().optional(),
      modelNumbers: z.string().trim().max(500).nullable().optional(),
      manufacturerCodes: z.string().trim().max(500).nullable().optional(),
      targetPrice: z.number().int().min(0).max(100_000_000).nullable().optional(),
      memo: z.string().trim().max(1000).nullable().optional(),
      imageUrl: z.string().trim().max(1000).nullable().optional(),
      status: z.enum(["active", "archived"]).optional(),
      searchNew: z.boolean().optional(),
      searchUsed: z.boolean().optional(),
      searchMarketplace: z.boolean().optional(),
      kakakuUrl: z.string().trim().max(2000).nullable().optional(),
      watch: z.boolean().optional(),
      watchIntervalMinutes: z
        .number()
        .int()
        .refine((v) => (WATCH_INTERVAL_MINUTES as readonly number[]).includes(v), {
          message: "監視間隔は 10分・30分・1時間・3時間・6時間・12時間・24時間・3日・1週間から選んでください",
        })
        .optional(),
      notifyEnabled: z.boolean().optional(),
      notifyOnTarget: z.boolean().optional(),
      notifyOnPriceDrop: z.boolean().optional(),
      notifyDropAmount: z.number().int().min(100).max(100_000_000).nullable().optional(),
      notifyDropPercent: z.number().int().min(1).max(90).nullable().optional(),
      // 代表の入荷チェック（任意）。渡さない場合は既存の入荷監視に触れない。
      stockWatchId: z.number().int().positive().nullable().optional(),
      stockUrl: z.string().trim().max(2000).nullable().optional(),
      stockLabel: z.string().trim().max(120).nullable().optional(),
      stockIntervalMinutes: z
        .number()
        .int()
        .refine((v) => isIntervalOrDisabled(v), {
          message: "入荷チェック間隔は 無効・10分・30分・1時間・3時間・6時間・12時間・24時間・3日・1週間から選んでください",
        })
        .optional(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      const { id, stockWatchId, stockUrl, stockLabel, stockIntervalMinutes, ...rest } = args;
      const hasStockFields =
        stockWatchId !== undefined || stockUrl !== undefined || stockLabel !== undefined || stockIntervalMinutes !== undefined;
      const patch: Record<string, unknown> = { updatedAt: new Date() };
      for (const [k, v] of Object.entries(rest)) {
        if (v !== undefined) patch[k] = v === "" ? null : v;
      }
      // 識別子は正規化して保存する（JANは検証、型番リストは重複除去）
      if (args.janCode !== undefined) patch.janCode = assertJanIfPresent(args.janCode);
      if (args.modelNumbers !== undefined) patch.modelNumbers = normalizeCodeList(args.modelNumbers);
      if (args.manufacturerCodes !== undefined) patch.manufacturerCodes = normalizeCodeList(args.manufacturerCodes);
      if (args.kakakuUrl !== undefined) patch.kakakuUrl = args.kakakuUrl ? normalizeKakakuUrl(args.kakakuUrl) : null;
      // 通知設定を変えたら、同じ価格でも次回チェックで改めて通知できるようリセット
      if (
        args.notifyEnabled !== undefined ||
        args.notifyOnTarget !== undefined ||
        args.notifyOnPriceDrop !== undefined ||
        args.notifyDropAmount !== undefined ||
        args.notifyDropPercent !== undefined
      ) {
        patch.lastNotifiedPrice = null;
      }
      await db.update(schema.products).set(patch).where(eq(schema.products.id, id));

      if (hasStockFields) {
        const trimmedUrl = typeof stockUrl === "string" ? stockUrl.trim() : "";
        if (stockIntervalMinutes != null && stockIntervalMinutes > 0 && !trimmedUrl && !stockWatchId) {
          throw new Error("入荷チェックを有効にする場合は、監視する商品ページのURLを入力してください（または間隔を「無効」にしてください）");
        }
        if (trimmedUrl) assertHttpUrl(trimmedUrl);
        if (stockWatchId) {
          const existingRows = await db.select().from(schema.pageWatches).where(eq(schema.pageWatches.id, stockWatchId));
          const existing = existingRows[0];
          if (existing && existing.productId === id) {
            if (!trimmedUrl && stockUrl !== undefined) {
              // URLを空にした = 代表の入荷チェックを取り消す
              await db.delete(schema.pageWatchChecks).where(eq(schema.pageWatchChecks.pageWatchId, existing.id));
              await db.delete(schema.pageWatches).where(eq(schema.pageWatches.id, existing.id));
            } else {
              const nextUrl = trimmedUrl || existing.url;
              const enabled = stockIntervalMinutes == null ? existing.enabled : stockIntervalMinutes !== 0;
              const intervalMinutes =
                stockIntervalMinutes != null && stockIntervalMinutes > 0 ? stockIntervalMinutes : existing.intervalMinutes;
              const urlChanged = nextUrl !== existing.url;
              await db
                .update(schema.pageWatches)
                .set({
                  label: stockLabel?.trim() ? stockLabel.trim() : existing.label,
                  url: nextUrl,
                  enabled,
                  intervalMinutes,
                  updatedAt: new Date(),
                  ...(urlChanged ? { lastNotifiedHash: null, lastNotifiedStatus: null, focusHash: null } : {}),
                })
                .where(eq(schema.pageWatches.id, existing.id));
            }
          }
        } else if (trimmedUrl) {
          const enabled = stockIntervalMinutes == null ? true : stockIntervalMinutes !== 0;
          const intervalMinutes = stockIntervalMinutes != null && stockIntervalMinutes > 0 ? stockIntervalMinutes : 30;
          await db.insert(schema.pageWatches).values({
            productId: id,
            label: stockLabel?.trim() || defaultStockLabel(trimmedUrl),
            url: trimmedUrl,
            includeKeywords: null,
            excludeKeywords: null,
            enabled,
            intervalMinutes,
            notifyEnabled: true,
            notifyOnInStock: true,
            notifyOnAnyChange: false,
            autoFocus: true,
          });
        }
      }
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  deleteProduct: defineAction({
    description: "商品とそのオファー・調査結果・履歴・入荷監視を削除する。",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      const watches = await db.select().from(schema.pageWatches).where(eq(schema.pageWatches.productId, args.id));
      for (const w of watches) {
        await db.delete(schema.pageWatchChecks).where(eq(schema.pageWatchChecks.pageWatchId, w.id));
      }
      await db.delete(schema.pageWatches).where(eq(schema.pageWatches.productId, args.id));
      await db.delete(schema.offers).where(eq(schema.offers.productId, args.id));
      await db.delete(schema.findings).where(eq(schema.findings.productId, args.id));
      await db.delete(schema.notifications).where(eq(schema.notifications.productId, args.id));
      await db.delete(schema.priceHistory).where(eq(schema.priceHistory.productId, args.id));
      await db.delete(schema.products).where(eq(schema.products.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  addOffer: defineAction({
    description: "商品に店舗オファー（本体価格・送料・ポイント・クーポン）を追加する。",
    request: z.object({
      productId: z.number().int().positive(),
      store: z.string().trim().min(1).max(120),
      price: z.number().int().min(0).max(100_000_000),
      shipping: z.number().int().min(0).max(10_000_000).default(0),
      points: z.number().int().min(0).max(10_000_000).default(0),
      coupon: z.number().int().min(0).max(10_000_000).default(0),
      url: z.string().trim().max(1000).optional(),
      note: z.string().trim().max(500).optional(),
      condition: z.enum(["new", "used"]).default("new"),
      // フリマ由来の出品か。新品／中古の区分で登録し、由来はこのフラグで保持する
      // （入札出品は常に由来ありとしてサーバーで確定する）
      isMarketplace: z.boolean().default(false),
      // 入札形式の出品か（定額／入札は区分ではなく出品の属性。入札価格は最安の数字に含めない）
      isBid: z.boolean().default(false),
      inStock: z.boolean().default(true),
      // 入札出品の終了日時（ISO文字列）。入札価格は終了まで変動するため一緒に保持する
      endsAt: z.string().trim().max(40).nullable().optional(),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const parsedEndsAt = args.endsAt ? new Date(args.endsAt) : null;
      const rows = await db
        .insert(schema.offers)
        .values({
          productId: args.productId,
          store: args.store,
          price: args.price,
          shipping: args.shipping,
          points: args.points,
          coupon: args.coupon,
          url: args.url || null,
          note: args.note || null,
          condition: args.condition,
          isMarketplace: args.isBid ? true : args.isMarketplace,
          isBid: args.isBid,
          source: "manual",
          inStock: args.inStock,
          endsAt: parsedEndsAt && Number.isFinite(parsedEndsAt.getTime()) ? parsedEndsAt : null,
          checkedAt: new Date(),
        })
        .returning({ id: schema.offers.id });
      const row = rows[0];
      if (!row) throw new Error("オファーの追加に失敗しました");
      await db
        .update(schema.products)
        .set({ updatedAt: new Date() })
        .where(eq(schema.products.id, args.productId));
      await snapshotProduct(ctx, args.productId);
      ctx.invalidateQueries();
      return { id: row.id };
    },
  }),

  updateOffer: defineAction({
    description: "店舗オファーを編集する。",
    request: z.object({
      id: z.number().int().positive(),
      store: z.string().trim().min(1).max(120).optional(),
      price: z.number().int().min(0).max(100_000_000).optional(),
      shipping: z.number().int().min(0).max(10_000_000).optional(),
      points: z.number().int().min(0).max(10_000_000).optional(),
      coupon: z.number().int().min(0).max(10_000_000).optional(),
      url: z.string().trim().max(1000).nullable().optional(),
      note: z.string().trim().max(500).nullable().optional(),
      condition: z.enum(["new", "used"]).optional(),
      isMarketplace: z.boolean().optional(),
      isBid: z.boolean().optional(),
      inStock: z.boolean().optional(),
      endsAt: z.string().trim().max(40).nullable().optional(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      const { id, ...rest } = args;
      const patch: Record<string, unknown> = { checkedAt: new Date() };
      for (const [k, v] of Object.entries(rest)) {
        if (v === undefined) continue;
        if (k === "endsAt") {
          const d = v ? new Date(v as string) : null;
          patch[k] = d && Number.isFinite(d.getTime()) ? d : null;
        } else {
          patch[k] = v === "" ? null : v;
        }
      }
      // 由来フラグは形式と矛盾させない（入札出品は常にフリマ由来）
      if (args.isBid === true) patch.isMarketplace = true;
      const rows = await db
        .update(schema.offers)
        .set(patch)
        .where(eq(schema.offers.id, id))
        .returning({ productId: schema.offers.productId });
      const pid = rows[0]?.productId;
      if (pid) {
        await db
          .update(schema.products)
          .set({ updatedAt: new Date() })
          .where(eq(schema.products.id, pid));
        await snapshotProduct(ctx, pid);
      }
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  deleteOffer: defineAction({
    description: "店舗オファーを削除する。",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .delete(schema.offers)
        .where(eq(schema.offers.id, args.id))
        .returning({ productId: schema.offers.productId });
      const pid = rows[0]?.productId;
      if (pid) await snapshotProduct(ctx, pid);
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  deleteFinding: defineAction({
    description: "Web調査結果（候補）を1件削除する。",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.findings).where(eq(schema.findings.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  clearFindings: defineAction({
    description: "商品のWeb調査結果をすべて消去する。",
    request: z.object({ productId: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      await db
        .delete(schema.findings)
        .where(eq(schema.findings.productId, args.productId));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  lookupProductCodes: defineAction({
    description: "商品名（と任意のブランド・既知の一部コード）から JAN・型番・メーカー型番を自動取得する。公式製品ページを最優先の根拠に照合し、確認できたコードだけを確定値として返し、確認できないコードは候補（Candidates）として分けて返す。登録フォームの自動入力用で、保存はしない。",
    request: z.object({
      name: z.string().trim().min(1).max(200),
      brand: z.string().trim().max(100).nullable().optional(),
      knownJan: z.string().trim().max(40).nullable().optional(),
      knownModels: z.string().trim().max(500).nullable().optional(),
    }),
    response: z.object({
      janCode: z.string().nullable(),
      janCandidate: z.string().nullable(),
      janVerified: z.boolean(),
      modelNumbers: z.string().nullable(),
      modelCandidates: z.string().nullable(),
      manufacturerCodes: z.string().nullable(),
      manufacturerCandidates: z.string().nullable(),
      sources: z.array(z.object({ title: z.string(), url: z.string().nullable() })),
      officialSources: z.array(z.object({ title: z.string(), url: z.string().nullable() })),
    }),
    async handler(ctx, args) {
      const found = await lookupIdentifiersInternal(ctx, { name: args.name, brand: args.brand ?? null, knownJan: args.knownJan ?? null, knownModels: args.knownModels ?? null });
      return found;
    },
  }),

  autoFillProductIdentifiers: defineAction({
    description: "既存商品の不足している JAN・型番・メーカー型番を自動取得し、公式ページ等で確認できたものだけを空欄に補完する（入力済みの値は上書きしない）。確認できないコードは候補として返すだけで保存しない。",
    request: z.object({ productId: z.number().int().positive() }),
    response: z.object({
      filled: z.object({ janCode: z.string().nullable(), modelNumbers: z.string().nullable(), manufacturerCodes: z.string().nullable() }),
      janCode: z.string().nullable(),
      modelNumbers: z.string().nullable(),
      manufacturerCodes: z.string().nullable(),
      janCandidate: z.string().nullable(),
      modelCandidates: z.string().nullable(),
      manufacturerCandidates: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.products).where(eq(schema.products.id, args.productId));
      const product = rows[0];
      if (!product) throw new Error("商品が見つかりません");
      const filled = { janCode: null as string | null, modelNumbers: null as string | null, manufacturerCodes: null as string | null };
      let janCode = product.janCode ?? null;
      let modelNumbers = product.modelNumbers ?? null;
      let manufacturerCodes = product.manufacturerCodes ?? null;
      let janCandidate: string | null = null;
      let modelCandidates: string | null = null;
      let manufacturerCandidates: string | null = null;
      if (!janCode || !modelNumbers || !manufacturerCodes) {
        const found = await lookupIdentifiersInternal(ctx, { name: product.name, brand: product.brand, knownJan: janCode, knownModels: modelNumbers });
        janCandidate = found.janVerified ? null : found.janCandidate;
        modelCandidates = found.modelCandidates;
        manufacturerCandidates = found.manufacturerCandidates;
        if (!janCode && found.janCode) { janCode = found.janCode; filled.janCode = found.janCode; }
        if (!modelNumbers && found.modelNumbers) { modelNumbers = found.modelNumbers; filled.modelNumbers = found.modelNumbers; }
        if (!manufacturerCodes && found.manufacturerCodes) { manufacturerCodes = found.manufacturerCodes; filled.manufacturerCodes = found.manufacturerCodes; }
        if (filled.janCode || filled.modelNumbers || filled.manufacturerCodes) {
          await db.update(schema.products).set({ janCode, modelNumbers, manufacturerCodes, updatedAt: new Date() }).where(eq(schema.products.id, product.id));
        }
      }
      ctx.invalidateQueries();
      return { filled, janCode, modelNumbers, manufacturerCodes, janCandidate, modelCandidates, manufacturerCandidates };
    },
  }),

  applyUserProvidedIdentifiers: defineAction({
    description: "ユーザーが提示した JAN・型番・メーカー型番を、商品名に一致する既存商品へ正確に反映する（ユーザーが提示した値そのものを使う）。",
    request: z.object({
      productNameContains: z.string().trim().min(1).max(200),
      janCode: z.string().trim().max(40),
      modelNumbers: z.string().trim().max(500),
      manufacturerCodes: z.string().trim().max(500),
    }),
    response: z.object({ updated: z.number(), productId: z.number().nullable() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const janCode = assertJanIfPresent(args.janCode);
      const modelNumbers = normalizeCodeList(args.modelNumbers);
      const manufacturerCodes = normalizeCodeList(args.manufacturerCodes);
      const prods = await db.select().from(schema.products);
      const needle = args.productNameContains.toLowerCase().replace(/\s+/g, "");
      const target = prods.find((pr) => pr.name.toLowerCase().replace(/\s+/g, "").includes(needle) || needle.includes(pr.name.toLowerCase().replace(/\s+/g, "").slice(0, 8)));
      if (!target) return { updated: 0, productId: null };
      await db.update(schema.products).set({ janCode, modelNumbers, manufacturerCodes, updatedAt: new Date() }).where(eq(schema.products.id, target.id));
      ctx.invalidateQueries();
      return { updated: 1, productId: target.id };
    },
  }),

  searchPrices: defineAction({
    description: "商品のON/OFF設定に従って新品・中古・フリマをWeb検索し、価格候補を調査結果として保存する。フリマの出品は状態情報で新品と判断できる根拠があるものだけ新品とし、それ以外はすべて中古とする（フリマ由来フラグ付きで新品／中古の区分へ入れる。「フリマ状態不明」の区分はない）。フリマON時はヤフオクの検索ページを直接取得し、即決価格のある出品は定額出品として、即決のない入札のみの出品は入札出品（属性）として現在の入札価格と終了日時で保存する。価格.comに掲載があれば店舗ごとの価格情報もオファーへ自動取込する。通知条件に当たれば通知も作る。アーカイブ済み商品は対象外（エラー）。",
    request: z.object({ productId: z.number().int().positive() }),
    response: z.object({ found: z.number(), newFound: z.number(), usedFound: z.number(), marketplaceFound: z.number(), bidFound: z.number(), kakakuImported: z.number(), kakakuUrl: z.string().nullable(), notified: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.products)
        .where(eq(schema.products.id, args.productId));
      const product = rows[0];
      if (!product) throw new Error("商品が見つかりません");
      if (product.status === "archived") throw new Error("この商品はアーカイブ済みのため、価格調査は行いません。調査するにはアクティブに戻してください。");
      const prev = await bestOffer(ctx, product.id);
      const { inserted, newInserted, usedInserted, marketplaceInserted, bidInserted, kakakuImported, kakakuUrl, minCandidate } = await runSearchForProduct(ctx, product);
      const notified = await maybeNotify(ctx, product, minCandidate, prev.price);
      ctx.invalidateQueries();
      return { found: inserted, newFound: newInserted, usedFound: usedInserted, marketplaceFound: marketplaceInserted, bidFound: bidInserted, kakakuImported, kakakuUrl, notified };
    },
  }),

  importKakakuPrices: defineAction({
    description: "価格.comに掲載されている商品について、掲載店舗ごとの価格情報（店舗名・価格・送料・在庫/発送目安・店舗ページへのリンク）を自動で取り込み、オファーとして保存する。商品の説明文などの商品情報は取り込まない。アーカイブ済み商品は対象外（エラー）。",
    request: z.object({ productId: z.number().int().positive() }),
    response: z.object({ found: z.boolean(), kakakuUrl: z.string().nullable(), imported: z.number(), error: z.string().nullable() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.products)
        .where(eq(schema.products.id, args.productId));
      const product = rows[0];
      if (!product) throw new Error("商品が見つかりません");
      if (product.status === "archived") throw new Error("この商品はアーカイブ済みのため、価格.com取込は行いません。取り込むにはアクティブに戻してください。");
      const result = await importKakakuPricesInternal(ctx, product);
      if (result.imported > 0) await snapshotProduct(ctx, product.id);
      ctx.invalidateQueries();
      return { found: result.kakakuUrl != null, kakakuUrl: result.kakakuUrl, imported: result.imported, error: result.error };
    },
  }),

  dailyRefresh: defineAction({
    description: "監視ONの商品のうち監視間隔が到来したものをWebで再調査し、入荷ページ監視も間隔が来たものをチェックして通知を作り、全商品の最安値を履歴に記録する（10分ごとの自動実行＋手動の強制再調査）。アーカイブ済み商品は価格再調査・入荷チェックとも対象外。",
    request: z.object({ force: z.boolean().default(false) }),
    response: z.object({
      checked: z.number(),
      skipped: z.number(),
      snapshots: z.number(),
      notifications: z.number(),
      pageWatchesChecked: z.number(),
      pageWatchesSkipped: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const prods = await db.select().from(schema.products);
      const now = new Date();
      let checked = 0;
      let skipped = 0;
      let notifications = 0;
      for (const p of prods) {
        if (p.watch && p.status !== "archived") {
          if (!args.force && !isDue(p, now)) {
            skipped++;
            continue;
          }
          try {
            const prev = await bestOffer(ctx, p.id);
            const { minCandidate } = await runSearchForProduct(ctx, p);
            if (await maybeNotify(ctx, p, minCandidate, prev.price)) notifications++;
            checked++;
          } catch {
            // one product failing must not stop the rest
          }
        }
      }
      // Page watches (入荷・変化監視)
      // アーカイブ済み商品の入荷監視は、価格の自動再調査と同じく対象外にする
      // （監視を終えて保管している商品にチェックも入荷通知も走らせない）。
      const statusByProductId = new Map(prods.map((p) => [p.id, p.status]));
      let pageWatchesChecked = 0;
      let pageWatchesSkipped = 0;
      const watches = await db.select().from(schema.pageWatches);
      for (const w of watches) {
        if (!w.enabled) continue;
        if (statusByProductId.get(w.productId) === "archived") {
          pageWatchesSkipped++;
          continue;
        }
        if (!args.force && !isPageWatchDue(w, now)) {
          pageWatchesSkipped++;
          continue;
        }
        try {
          const r = await runPageWatchCheck(ctx, w);
          if (r.notified) notifications++;
          pageWatchesChecked++;
        } catch {
          // continue
        }
      }
      let snapshots = 0;
      for (const p of prods) {
        await snapshotProduct(ctx, p.id);
        snapshots++;
      }
      ctx.invalidateQueries();
      return { checked, skipped, snapshots, notifications, pageWatchesChecked, pageWatchesSkipped };
    },
  }),

  createPageWatch: defineAction({
    description: "指定URLの入荷・ページ変化監視を新規作成する。商品に紐づけ、キーワードで在庫判定する。",
    request: z.object({
      productId: z.number().int().positive(),
      label: z.string().trim().min(1).max(120),
      url: z.string().trim().min(1).max(2000),
      includeKeywords: z.string().trim().max(2000).optional(),
      excludeKeywords: z.string().trim().max(2000).optional(),
      enabled: z.boolean().default(true),
      intervalMinutes: z
        .number()
        .int()
        .refine((v) => (WATCH_INTERVAL_MINUTES as readonly number[]).includes(v), {
          message: "監視間隔は 10分・30分・1時間・3時間・6時間・12時間・24時間・3日・1週間から選んでください",
        })
        .default(30),
      notifyEnabled: z.boolean().default(true),
      notifyOnInStock: z.boolean().default(true),
      notifyOnAnyChange: z.boolean().default(false),
      autoFocus: z.boolean().default(true),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      // basic URL validation
      try {
        const u = new URL(args.url);
        if (!/^https?:$/.test(u.protocol)) throw new Error("URLは http:// または https:// で始めてください");
      } catch (e) {
        if (e instanceof Error && e.message.includes("http")) throw e;
        throw new Error("URLの形式が正しくありません");
      }
      const rows = await db
        .insert(schema.pageWatches)
        .values({
          productId: args.productId,
          label: args.label,
          url: args.url,
          includeKeywords: args.includeKeywords || null,
          excludeKeywords: args.excludeKeywords || null,
          enabled: args.enabled,
          intervalMinutes: args.intervalMinutes,
          notifyEnabled: args.notifyEnabled,
          notifyOnInStock: args.notifyOnInStock,
          notifyOnAnyChange: args.notifyOnAnyChange,
          autoFocus: args.autoFocus,
        })
        .returning({ id: schema.pageWatches.id });
      const row = rows[0];
      if (!row) throw new Error("入荷監視の作成に失敗しました");
      ctx.invalidateQueries();
      return { id: row.id };
    },
  }),

  updatePageWatch: defineAction({
    description: "入荷・ページ変化監視の設定を更新する。",
    request: z.object({
      id: z.number().int().positive(),
      productId: z.number().int().positive().optional(),
      label: z.string().trim().min(1).max(120).optional(),
      url: z.string().trim().min(1).max(2000).optional(),
      includeKeywords: z.string().trim().max(2000).nullable().optional(),
      excludeKeywords: z.string().trim().max(2000).nullable().optional(),
      enabled: z.boolean().optional(),
      intervalMinutes: z
        .number()
        .int()
        .refine((v) => (WATCH_INTERVAL_MINUTES as readonly number[]).includes(v), {
          message: "監視間隔は 10分・30分・1時間・3時間・6時間・12時間・24時間・3日・1週間から選んでください",
        })
        .optional(),
      notifyEnabled: z.boolean().optional(),
      notifyOnInStock: z.boolean().optional(),
      notifyOnAnyChange: z.boolean().optional(),
      autoFocus: z.boolean().optional(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      if (args.url) {
        try {
          const u = new URL(args.url);
          if (!/^https?:$/.test(u.protocol)) throw new Error("URLは http:// または https:// で始めてください");
        } catch (e) {
          if (e instanceof Error && e.message.includes("http")) throw e;
          throw new Error("URLの形式が正しくありません");
        }
      }
      const { id, ...rest } = args;
      const patch: Record<string, unknown> = { updatedAt: new Date() };
      for (const [k, v] of Object.entries(rest)) {
        if (v !== undefined) patch[k] = v === "" ? null : v;
      }
      // URLやキーワード、自動エリア特定が変わったら次回はベースラインから再判定できるようリセット
      if (args.url !== undefined || args.includeKeywords !== undefined || args.excludeKeywords !== undefined || args.autoFocus !== undefined) {
        patch.lastNotifiedHash = null;
        patch.lastNotifiedStatus = null;
        patch.focusHash = null;
      }
      await db.update(schema.pageWatches).set(patch).where(eq(schema.pageWatches.id, id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  deletePageWatch: defineAction({
    description: "入荷・ページ変化監視を削除する（チェック履歴も削除）。",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.pageWatchChecks).where(eq(schema.pageWatchChecks.pageWatchId, args.id));
      await db.delete(schema.pageWatches).where(eq(schema.pageWatches.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  checkPageWatch: defineAction({
    description: "入荷監視ページを今すぐ1件チェックし、在庫状態と変化を判定して必要なら通知する。アーカイブ済み商品の入荷監視は対象外（エラー）。",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ status: z.string(), notified: z.boolean(), changed: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.pageWatches).where(eq(schema.pageWatches.id, args.id));
      const watch = rows[0];
      if (!watch) throw new Error("入荷監視が見つかりません");
      const prodRows = await db.select().from(schema.products).where(eq(schema.products.id, watch.productId));
      if (prodRows[0]?.status === "archived") throw new Error("この商品はアーカイブ済みのため、入荷チェックは行いません。チェックするにはアクティブに戻してください。");
      const result = await runPageWatchCheck(ctx, watch);
      ctx.invalidateQueries();
      return result;
    },
  }),

  checkAllPageWatches: defineAction({
    description: "有効な入荷監視をすべて今すぐチェックする（間隔を無視）。アーカイブ済み商品の入荷監視は対象外。",
    request: z.object({}),
    response: z.object({ checked: z.number(), notified: z.number() }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const watches = await db.select().from(schema.pageWatches).where(eq(schema.pageWatches.enabled, true));
      const prods = await db.select().from(schema.products);
      const statusByProductId = new Map(prods.map((p) => [p.id, p.status]));
      let checked = 0;
      let notified = 0;
      for (const w of watches) {
        if (statusByProductId.get(w.productId) === "archived") continue;
        try {
          const r = await runPageWatchCheck(ctx, w);
          if (r.notified) notified++;
          checked++;
        } catch {
          // continue
        }
      }
      ctx.invalidateQueries();
      return { checked, notified };
    },
  }),

  markNotificationRead: defineAction({
    description: "通知を1件既読にする。",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.notifications)
        .set({ isRead: true })
        .where(eq(schema.notifications.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  markAllNotificationsRead: defineAction({
    description: "通知をすべて既読にする。",
    request: z.object({}),
    response: okResponse,
    async handler(ctx): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.notifications)
        .set({ isRead: true })
        .where(eq(schema.notifications.isRead, false));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  deleteNotification: defineAction({
    description: "通知を1件削除する。",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.notifications).where(eq(schema.notifications.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),
} satisfies ActionsModule;
