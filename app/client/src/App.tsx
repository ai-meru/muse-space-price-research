import { useMemo, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";

const FIELDS = actionFields<typeof Actions>();

type Product = ApiResponse<typeof api, "listProducts">["products"][number];
type Offer = Product["offers"][number];
type Finding = Product["findings"][number];
type Notification = ApiResponse<typeof api, "listProducts">["notifications"][number];
type PageWatch = ApiResponse<typeof api, "listProducts">["pageWatches"][number];
type PageWatchCheck = PageWatch["checks"][number];

const PAGE_WATCH_STATUS: Record<string, { label: string; dot: string; cls: string }> = {
  in_stock: { label: "入荷の可能性あり", dot: "🟢", cls: "bg-emerald-100 text-emerald-800 border-emerald-300 dark:bg-emerald-900/40 dark:text-emerald-200" },
  out_of_stock: { label: "在庫なし", dot: "⚪", cls: "bg-[var(--surface2)] text-[var(--dim)] border-[var(--border)]" },
  changed: { label: "変化あり", dot: "🟠", cls: "bg-orange-100 text-orange-800 border-orange-300 dark:bg-orange-900/40 dark:text-orange-200" },
  unknown: { label: "未判定", dot: "⚪", cls: "bg-[var(--surface2)] text-[var(--dim)] border-[var(--border)]" },
  error: { label: "取得エラー", dot: "🔴", cls: "bg-red-100 text-red-800 border-red-300 dark:bg-red-900/40 dark:text-red-200" },
};
function watchStatusInfo(s: string) {
  return PAGE_WATCH_STATUS[s] ?? PAGE_WATCH_STATUS.unknown!;
}

const INTERVAL_OPTIONS: { minutes: number; label: string }[] = [
  { minutes: 10, label: "10分ごと" },
  { minutes: 30, label: "30分ごと" },
  { minutes: 60, label: "1時間ごと" },
  { minutes: 180, label: "3時間ごと" },
  { minutes: 360, label: "6時間ごと" },
  { minutes: 720, label: "12時間ごと" },
  { minutes: 1440, label: "毎日" },
  { minutes: 4320, label: "3日ごと" },
  { minutes: 10080, label: "1週間ごと" },
];
function intervalLabel(minutes: number): string {
  return INTERVAL_OPTIONS.find((o) => o.minutes === minutes)?.label ?? `${minutes}分ごと`;
}
// ステータス行用の短い間隔表記（「3時間ごと」→「3時間」、「10分ごと」→「10分」）
function shortIntervalLabel(minutes: number): string {
  return intervalLabel(minutes).replace(/ごと$/, "");
}
function BellIcon({ off }: { off?: boolean }) {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
      <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
      {off && <line x1="3" y1="3" x2="21" y2="21" strokeWidth="2.2" />}
    </svg>
  );
}
function ClockIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </svg>
  );
}
function BoxIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z" />
      <path d="m3.3 7 8.7 5 8.7-5" />
      <path d="M12 22V12" />
    </svg>
  );
}
// 監視の選択肢は「間隔」＋「無効」を1つのセレクトに統一する（0 = 無効）。
// 別々のON/OFFトグルは置かない。
const INTERVAL_WITH_DISABLED: { minutes: number; label: string }[] = [
  { minutes: 0, label: "無効（監視しない）" },
  ...INTERVAL_OPTIONS,
];

const CATEGORIES = ["家電・ガジェット", "PC・周辺機器", "NAS・ストレージ", "スマホ・タブレット", "ゲーム", "日用品・消耗品", "食品・飲料", "ファッション", "家具・インテリア", "その他"];
/* ステータスは2種類だけにする（ユーザーの整理方針）：
   - active（アクティブ）＝今監視している／これから監視する商品
   - archived（アーカイブ）＝監視を終えて、情報を保管しておく商品
   旧ステータス（検討中／様子見・監視／購入済み）は移行で寄せ済みだが、
   万一旧値が残っていても表示・編集で壊れないよう寄せて扱う。 */
const STATUS_LABEL: Record<string, string> = {
  active: "アクティブ",
  archived: "アーカイブ",
};
function normalizeStatus(s: string | null | undefined): "active" | "archived" {
  return s === "archived" || s === "bought" ? "archived" : "active";
}
function statusLabel(s: string | null | undefined): string {
  return STATUS_LABEL[normalizeStatus(s)] ?? "アクティブ";
}

function yen(n: number | null | undefined): string {
  if (n == null) return "—";
  return "¥" + n.toLocaleString("ja-JP");
}
/* ---- 時刻表示・入力変換の基準タイムゾーン ----
   サーバーから渡された「保存済みの利用者タイムゾーン」（listProducts の
   userTimezone）で表示・変換する。App がデータ取得のたびに setSavedTimeZone で
   設定する。渡されていない場合だけ、従来どおり端末のローカル時刻に
   フォールバックする。 */
let savedTimeZone: string | null = null;
function setSavedTimeZone(tz: string | null | undefined): void {
  if (tz && tz !== savedTimeZone) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: tz });
      savedTimeZone = tz;
    } catch {
      savedTimeZone = null;
    }
  }
}
// 指定タイムゾーンでの年月日時分を数値で取り出す
function zonedParts(d: Date, timeZone: string): { year: number; month: number; day: number; hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    hourCycle: "h23",
  }).formatToParts(d);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? "0");
  return { year: get("year"), month: get("month"), day: get("day"), hour: get("hour") % 24, minute: get("minute") };
}
function fmtDate(iso: string | null): string {
  if (!iso) return "未チェック";
  const d = new Date(iso);
  if (savedTimeZone) {
    try {
      const p = zonedParts(d, savedTimeZone);
      return `${p.month}/${p.day} ${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
    } catch {
      // 保存タイムゾーンで変換できない場合は端末ローカル時刻にフォールバック
    }
  }
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
// 指定タイムゾーンでの「その瞬間のUTCからのずれ」（ミリ秒）。壁時計→UTC変換に使う
function timeZoneOffsetMs(d: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
    hourCycle: "h23",
  }).formatToParts(d);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? "0");
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour") % 24, get("minute"), get("second"));
  return asUtc - Math.floor(d.getTime() / 1000) * 1000;
}
// datetime-local の入力値（保存タイムゾーンの壁時計）を ISO 文字列（UTC）に変換する。
// 保存タイムゾーンが無い場合は従来どおり端末ローカル時刻として解釈する。
function localInputToIso(value: string): string {
  if (!savedTimeZone) return new Date(value).toISOString();
  const m = value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (!m) return new Date(value).toISOString();
  const wallAsUtc = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
  // ずれは変換前後でほぼ変わらないため、2回反復して確定させる
  let utc = wallAsUtc - timeZoneOffsetMs(new Date(wallAsUtc), savedTimeZone);
  utc = wallAsUtc - timeZoneOffsetMs(new Date(utc), savedTimeZone);
  return new Date(utc).toISOString();
}
function parseNum(s: string): number | null {
  const t = s.replace(/[,、\s¥円%]/g, "");
  if (!t) return null;
  const n = parseInt(t, 10);
  return Number.isFinite(n) ? n : null;
}
function dropInfo(prev: number | null, curr: number | null): { amount: number; percent: string } | null {
  if (prev == null || curr == null || prev <= curr || prev <= 0) return null;
  const amount = prev - curr;
  return { amount, percent: (Math.round((amount / prev) * 1000) / 10).toString() };
}

/* ---- 最安表示は新品・中古だけを選ぶ＆最安の数字は定額だけ ----
   区分は新品／中古だけ（「フリマ状態不明」の区分は廃止）。
   定額か入札かは区分にせず、出品ごとの属性（isBid）として持ち、店舗価格リストと
   最安ボックスの詳細に「定額」「入札」と表示するだけにする（入札なら終了日時も）。
   フリマの出品（ヤフオクの即決価格つき出品・入札のみの出品、
   Yahoo!フリマ・メルカリ・ラクマ等の定額出品）は、出品の状態情報で新品と
   判断できる根拠があるものだけを新品とし、状態情報がない／判別できないものは
   すべて中古として、店舗価格・最安では新品／中古の区分に入れて表示する
   （由来は出品元バッジで示す）。
   「最安の表示」は：
   - 新品・中古のチェック（既定は両方選択。最後の1つは外せない）。
   - フリマ由来の出品を含めるかの切替（自由にON/OFF可。OFFのときは
     フリマ由来の出品を店舗価格リストから消し、最安の計算からも除く）。
   最安の数字は定額出品だけから計算する。入札価格は最安ボックスの詳細に表示し、
   定額出品が1件もない場合だけ、入札であることを明記して数字として表示する。
   選択はカードの最安表示・店舗価格リスト・比較の表示に反映する。混ぜた価格は
   見出しに出さず、並び替え・目標判定に使う代表価格も選択中の区分だけから取る
   （新品→中古の順に優先。目標達成の判定は定額の最安だけで行う）。 */
type PriceConditionKey = "new" | "used";
type ConditionFilterKey = "all" | PriceConditionKey;
type BestSelection = { conditions: ReadonlySet<"new" | "used">; includeMarketplace: boolean };
const DEFAULT_BEST_SEL: BestSelection = { conditions: new Set(["new", "used"]), includeMarketplace: true };
const CONDITION_ORDER: PriceConditionKey[] = ["new", "used"];
type ConditionBest = {
  condition: PriceConditionKey;
  label: string;
  // 最安の数字（定額の最安。定額が無い場合だけ入札の最安になり、そのとき priceIsBid=true）
  price: number | null;
  store: string | null;
  offer: Offer | null;
  priceIsBid: boolean;
  // 定額出品だけの最安（目標達成の判定はこちらを使う）
  fixedPrice: number | null;
  // 入札出品の最安（詳細表示用）
  bidOffer: Offer | null;
};
// フリマ由来の出品かどうか
function isMarketplaceOrigin(x: { condition: string; isMarketplace?: boolean }): boolean {
  return x.isMarketplace === true;
}
// 出品元の名前（ヤフオク／Yahoo!フリマ／メルカリ／ラクマ等）。バッジ表示用に
// URL・店舗名・出典から判別する。判別できなければ汎用の呼び方にする。
function marketplaceOriginName(x: { store?: string | null; url?: string | null; source?: string | null }): string {
  const text = `${x.url ?? ""} ${x.store ?? ""} ${x.source ?? ""}`;
  if (/paypayfleamarket|fleamarket\.yahoo/.test(text) || /Yahoo!フリマ|PayPayフリマ/.test(text)) return "Yahoo!フリマ";
  if (/auctions\.yahoo/.test(text) || /ヤフオク/.test(text)) return "ヤフオク";
  if (/mercari/.test(text) || /メルカリ/.test(text)) return "メルカリ";
  if (/fril\.jp/.test(text) || /ラクマ|フリル/.test(text)) return "ラクマ";
  if (/jmty/.test(text) || /ジモティー/.test(text)) return "ジモティー";
  if (/karrot/.test(text) || /カロット/.test(text)) return "カロット";
  return "フリマ";
}
// 出品元バッジの文言（形式つき）：「ヤフオク出品（定額）」「ヤフオク出品（入札）」
function originBadgeLabel(x: { store?: string | null; url?: string | null; source?: string | null; isBid?: boolean }): string {
  return `${marketplaceOriginName(x)}出品（${x.isBid ? "入札" : "定額"}）`;
}
// プールの中での最安オファー（在庫ありを優先する選び方はサーバー側の集計と同じ）
function bestOfferFrom(pool: Offer[]): Offer | null {
  if (pool.length === 0) return null;
  const inStock = pool.filter((o) => o.inStock);
  const use = inStock.length ? inStock : pool;
  return use.reduce((a, b) => (b.effectivePrice < a.effectivePrice ? b : a));
}
// 区分ごとの最安を店舗価格（オファー）から計算する。フリマ由来を含めるかどうかで
// 新品・中古の最安が変わるため、サーバーの集計値ではなくオファー一覧から計算し直す。
// 数字は定額出品だけから取り、入札の最安は詳細表示用に分けて持つ。
function conditionBests(p: Product, sel: BestSelection): ConditionBest[] {
  const mk = (condition: PriceConditionKey, label: string): ConditionBest => {
    const pool = p.offers.filter((o) => o.condition === condition && (sel.includeMarketplace || !isMarketplaceOrigin(o)));
    const fixed = bestOfferFrom(pool.filter((o) => !o.isBid));
    const bid = bestOfferFrom(pool.filter((o) => o.isBid));
    const main = fixed ?? bid;
    return {
      condition, label,
      price: main ? main.effectivePrice : null,
      store: main ? main.store : null,
      offer: main,
      priceIsBid: fixed == null && bid != null,
      fixedPrice: fixed ? fixed.effectivePrice : null,
      bidOffer: bid,
    };
  };
  return [
    mk("new", "新品"),
    mk("used", "中古"),
  ];
}
function visibleBests(p: Product, sel: BestSelection): ConditionBest[] {
  return conditionBests(p, sel).filter((b) => sel.conditions.has(b.condition));
}
function primaryBestPrice(p: Product, sel: BestSelection): number | null {
  const bests = conditionBests(p, sel);
  for (const c of CONDITION_ORDER) {
    if (!sel.conditions.has(c)) continue;
    const b = bests.find((x) => x.condition === c);
    if (b && b.price != null) return b.price;
  }
  return null;
}
function conditionLabel(c: string): string {
  return c === "used" ? "中古" : c === "new" ? "新品" : "区分不明";
}
function conditionBadgeCls(c: string): string {
  return c === "used"
    ? "bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200"
    : "bg-[var(--teal-soft)] text-[var(--teal)]";
}
function achievedConditions(p: Product, sel: BestSelection): ConditionBest[] {
  if (p.targetPrice == null) return [];
  // 目標達成は定額の最安だけで判定する（入札価格は終了まで変動し、その価格で買える保証がないため）
  return visibleBests(p, sel).filter((b) => b.fixedPrice != null && b.fixedPrice <= (p.targetPrice as number));
}

const inputCls = "w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--text)]";
const labelCls = "block text-xs font-bold text-[var(--dim)] mb-1";
const btnPrimary = "rounded-lg bg-[var(--text)] text-[var(--bg)] px-4 py-2.5 text-sm font-bold disabled:opacity-50";
const btnGhost = "rounded-lg border border-[var(--border)] px-3 py-2 text-xs font-bold disabled:opacity-50";

/* ---------------- Product Form ---------------- */
type ProductFormValues = {
  name: string; category: string; brand: string; targetPrice: number | null;
  memo: string; imageUrl: string; status: string; watch: boolean;
  watchIntervalMinutes: number; notifyEnabled: boolean; notifyOnTarget: boolean; notifyOnPriceDrop: boolean;
  notifyDropAmount: number | null; notifyDropPercent: number | null;
  stockUrl: string; stockLabel: string; stockIntervalMinutes: number; stockWatchId: number | null;
  janCode: string; modelNumbers: string; manufacturerCodes: string;
  searchNew: boolean; searchUsed: boolean; searchMarketplace: boolean; kakakuUrl: string;
};
function ProductForm({
  initial, primaryWatch, watchCount, onClose, onSave, saving, error,
}: {
  initial: Product | null;
  primaryWatch: PageWatch | null;
  watchCount: number;
  onClose: () => void;
  onSave: (v: ProductFormValues) => void;
  saving: boolean;
  error: string | null;
}) {
  const [name, setName] = useState(initial?.name ?? "");
  const [category, setCategory] = useState(initial?.category ?? "その他");
  const [brand, setBrand] = useState(initial?.brand ?? "");
  const [target, setTarget] = useState(initial?.targetPrice != null ? String(initial.targetPrice) : "");
  const [memo, setMemo] = useState(initial?.memo ?? "");
  const [imageUrl, setImageUrl] = useState(initial?.imageUrl ?? "");
  const [status, setStatus] = useState<string>(initial ? normalizeStatus(initial.status) : "active");
  // 価格調査：0 = 無効、それ以外は間隔（分）
  const [priceInterval, setPriceInterval] = useState<number>(initial ? (initial.watch ? initial.watchIntervalMinutes : 0) : 0);
  const [notifyEnabled, setNotifyEnabled] = useState(initial?.notifyEnabled ?? true);
  const [notifyOnTarget, setNotifyOnTarget] = useState(initial?.notifyOnTarget ?? true);
  const [notifyOnPriceDrop, setNotifyOnPriceDrop] = useState(initial?.notifyOnPriceDrop ?? true);
  const [dropAmount, setDropAmount] = useState(initial?.notifyDropAmount != null ? String(initial.notifyDropAmount) : "");
  const [dropPercent, setDropPercent] = useState(initial?.notifyDropPercent != null ? String(initial.notifyDropPercent) : "");
  // 入荷チェック：0 = 無効、それ以外は間隔（分）。編集時は代表の入荷監視（最初の1件）を対象にする
  const [stockUrl, setStockUrl] = useState(primaryWatch?.url ?? "");
  const [stockLabel, setStockLabel] = useState(primaryWatch?.label ?? "");
  const [stockInterval, setStockInterval] = useState<number>(primaryWatch ? (primaryWatch.enabled ? primaryWatch.intervalMinutes : 0) : 0);
  const [nameErr, setNameErr] = useState("");
  const [stockErr, setStockErr] = useState("");
  const [condErr, setCondErr] = useState("");
  // 調査対象（新品／中古／フリマ）のON/OFF
  const [searchNew, setSearchNew] = useState(initial?.searchNew ?? true);
  const [searchUsed, setSearchUsed] = useState(initial?.searchUsed ?? false);
  const [searchMarketplace, setSearchMarketplace] = useState(initial?.searchMarketplace ?? false);
  const [kakakuUrl, setKakakuUrl] = useState(initial?.kakakuUrl ?? "");
  // 商品コード・型番（すべて任意。空欄でも登録時に自動取得される）
  const [janCode, setJanCode] = useState(initial?.janCode ?? "");
  const [modelNumbers, setModelNumbers] = useState(initial?.modelNumbers ?? "");
  const [manufacturerCodes, setManufacturerCodes] = useState(initial?.manufacturerCodes ?? "");
  const [looking, setLooking] = useState(false);
  const [lookupMsg, setLookupMsg] = useState("");
  async function doLookup() {
    if (!name.trim()) { setLookupMsg("先に商品名を入力してください。商品名だけで自動取得できます。"); return; }
    setLooking(true); setLookupMsg("");
    try {
      const r = await api.lookupProductCodes({ name: name.trim(), brand: brand.trim() || null, knownJan: janCode.trim() || null, knownModels: modelNumbers.trim() || null });
      let filled = 0;
      // 自動入力するのは、公式ページや販売ページで商品名と一緒に確認できたコードだけ。それ以外は自動確定しない。
      if (r.janVerified && r.janCode && !janCode.trim()) { setJanCode(r.janCode); filled++; }
      if (r.modelNumbers) { setModelNumbers((prev) => { if (!prev.trim()) { filled++; return r.modelNumbers ?? prev; } return prev; }); }
      if (r.manufacturerCodes && !manufacturerCodes.trim()) { setManufacturerCodes(r.manufacturerCodes); filled++; }
      setLookupMsg(filled > 0
        ? "商品名と一緒に確認できたコードを自動入力しました。空欄のままでも、登録したときに不足分を自動で補います。"
        : "商品名と一緒に確認できるコードは見つかりませんでした。空欄のまま登録しても大丈夫です（価格調査は商品名で続けます）。分かった分だけ入力しても使えます。");
    } catch {
      setLookupMsg("自動取得に失敗しました。空欄のまま登録しても、登録時に再試行します。");
    } finally { setLooking(false); }
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    if (!name.trim()) { setNameErr("商品名を入力してください"); return; }
    if (stockInterval !== 0 && !stockUrl.trim()) {
      setStockErr("入荷チェックを有効にする場合は、監視する商品ページのURLを入力してください（または間隔を「無効」にしてください）");
      return;
    }
    if (stockUrl.trim() && !/^https?:\/\//i.test(stockUrl.trim())) {
      setStockErr("入荷チェックのURLは https:// で始まる形で入力してください");
      return;
    }
    setStockErr("");
    if (priceInterval !== 0 && !searchNew && !searchUsed && !searchMarketplace) {
      setCondErr("新品・中古・フリマのどれかはONにしてください（または価格調査を「無効」にしてください）");
      return;
    }
    if (kakakuUrl.trim() && !/kakaku\.com\/item\//i.test(kakakuUrl.trim())) {
      setCondErr("価格.comのURLは https://kakaku.com/item/K000… の形式で入力してください（空欄なら自動で探します）");
      return;
    }
    setCondErr("");
    const amt = parseNum(dropAmount);
    const pct = parseNum(dropPercent);
    onSave({
      name: name.trim(), category, brand: brand.trim(), targetPrice: parseNum(target),
      memo: memo.trim(), imageUrl: imageUrl.trim(), status,
      watch: priceInterval !== 0,
      watchIntervalMinutes: priceInterval === 0 ? 1440 : priceInterval,
      notifyEnabled, notifyOnTarget, notifyOnPriceDrop,
      notifyDropAmount: amt != null && amt >= 100 ? amt : null,
      notifyDropPercent: pct != null && pct >= 1 && pct <= 90 ? pct : null,
      stockUrl: stockUrl.trim(), stockLabel: stockLabel.trim(),
      stockIntervalMinutes: stockInterval, stockWatchId: primaryWatch?.id ?? null,
      janCode: janCode.trim(), modelNumbers: modelNumbers.trim(), manufacturerCodes: manufacturerCodes.trim(),
      searchNew, searchUsed, searchMarketplace, kakakuUrl: kakakuUrl.trim(),
    });
  }
  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50 sm:p-4" role="dialog" aria-label={initial ? "商品を編集" : "商品を追加"}>
      <form onSubmit={submit} className="w-full max-w-lg max-h-[92vh] overflow-y-auto rounded-t-2xl sm:rounded-2xl bg-[var(--surface)] p-5 shadow-xl">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-lg font-black">{initial ? "商品を編集" : "商品を追加"}</h2>
          <button type="button" onClick={onClose} aria-label="閉じる" className="px-3 text-xl leading-none">×</button>
        </div>
        <div className="space-y-3">
          <div>
            <label htmlFor="pf-name" className={labelCls}>商品名 *</label>
            <input id="pf-name" {...FIELDS.createProduct.name} className={inputCls} value={name} onChange={(e) => setName(e.target.value)} placeholder="例：UGREEN NASync DXP8800 Plus" />
            {nameErr && <p className="text-xs text-[var(--accent)] mt-1">{nameErr}</p>}
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="pf-cat" className={labelCls}>カテゴリ</label>
              <select id="pf-cat" className={inputCls} value={category} onChange={(e) => setCategory(e.target.value)}>
                {CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
            </div>
            <div>
              <label htmlFor="pf-brand" className={labelCls}>メーカー・ブランド</label>
              <input id="pf-brand" {...FIELDS.createProduct.brand} className={inputCls} value={brand} onChange={(e) => setBrand(e.target.value)} placeholder="任意" />
            </div>
            <div>
              <label htmlFor="pf-target" className={labelCls}>目標価格（実質・円）</label>
              <input id="pf-target" inputMode="numeric" className={`${inputCls} num`} value={target} onChange={(e) => setTarget(e.target.value)} placeholder="例：180000" />
            </div>
            <div>
              <label htmlFor="pf-status" className={labelCls}>ステータス</label>
              <select id="pf-status" className={inputCls} value={status} onChange={(e) => setStatus(e.target.value)}>
                {Object.entries(STATUS_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
              <p className="text-[11px] text-[var(--dim)] mt-1">アクティブ＝今監視している／これから監視する。アーカイブ＝監視を終えて情報を保管（価格調査・入荷チェックは自動・手動とも行いません）。</p>
            </div>
          </div>
          <div>
            <label htmlFor="pf-memo" className={labelCls}>メモ（型番・容量・条件など）</label>
            <textarea id="pf-memo" {...FIELDS.createProduct.memo} className={inputCls} rows={2} value={memo} onChange={(e) => setMemo(e.target.value)} />
          </div>
          <div>
            <label htmlFor="pf-img" className={labelCls}>画像URL（任意）</label>
            <input id="pf-img" {...FIELDS.createProduct.imageUrl} className={inputCls} value={imageUrl} onChange={(e) => setImageUrl(e.target.value)} placeholder="https://…" />
          </div>
          <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-3 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm font-black">商品コード・型番 <span className="text-xs font-bold text-[var(--dim)]">（すべて任意）</span></p>
              <button type="button" onClick={doLookup} disabled={looking} className="rounded-lg bg-[var(--teal)] text-white px-3 py-2 text-xs font-black disabled:opacity-50">{looking ? "自動取得中…" : "商品名から自動取得"}</button>
            </div>
            <p className="text-[11px] text-[var(--dim)] leading-relaxed">入力しなくて大丈夫です。商品名だけでも登録でき、空欄は登録したときにWebから自動で補います。一部だけ分かっている場合は、分かった分だけ入力すれば、残りを自動取得します。自動取得で確定するのは、公式ページや販売ページで商品名と一緒に確認できたコードだけです（確認できないコードは自動では入れません）。JAN・型番があると、別モデルやアクセサリを混ぜずに価格を調べられます。</p>
            <div>
              <label htmlFor="pf-jan" className={labelCls}>JANコード（任意・空欄で自動取得）</label>
              <input id="pf-jan" {...FIELDS.createProduct.janCode} inputMode="numeric" className={`${inputCls} num`} value={janCode} onChange={(e) => setJanCode(e.target.value)} placeholder="例：4595555318077（空欄でもOK）" />
            </div>
            <div className="grid sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="pf-models" className={labelCls}>製品型番／モデル番号（任意）</label>
                <input id="pf-models" {...FIELDS.createProduct.modelNumbers} className={inputCls} value={modelNumbers} onChange={(e) => setModelNumbers(e.target.value)} placeholder="例：DXP8800 Plus, DXP8800PLUS" />
              </div>
              <div>
                <label htmlFor="pf-mfr" className={labelCls}>メーカー型番・管理型番（任意）</label>
                <input id="pf-mfr" {...FIELDS.createProduct.manufacturerCodes} className={inputCls} value={manufacturerCodes} onChange={(e) => setManufacturerCodes(e.target.value)} placeholder="例：55220, 55220B, UGR-NA-000005" />
              </div>
            </div>
            <p className="text-[11px] text-[var(--dim)]">複数ある場合はカンマで区切ってください。スラッシュは区切りではなく型番の一部として扱います（例：MU9D3J/A は1つの型番）。検索では JAN → 型番 → メーカー型番 → 商品名 の順に調べ、一致した候補を優先します。</p>
            {lookupMsg && <p className="text-xs font-bold text-[var(--teal)]">{lookupMsg}</p>}
          </div>
          <div className="rounded-lg bg-[var(--surface2)] px-3 py-3 space-y-3">
            <p className="text-sm font-black">価格調査</p>
            <div>
              <label htmlFor="pf-interval" className={labelCls}>価格調査の間隔（「無効」を選ぶと自動で調べません）</label>
              <select id="pf-interval" className={inputCls} value={priceInterval} onChange={(e) => setPriceInterval(Number(e.target.value))}>
                {INTERVAL_WITH_DISABLED.map((o) => <option key={o.minutes} value={o.minutes}>{o.label}</option>)}
              </select>
              <p className="text-[11px] text-[var(--dim)] mt-1">価格だけ見たいときは入荷チェックを無効に、入荷だけ見たいときは価格調査を無効にしてください。間隔は入荷チェックとは別々に決められます。</p>
            </div>
            <div className="border-t border-[var(--border)] pt-3">
              <p className={labelCls}>調査対象（新品／中古／フリマはそれぞれON/OFFできます）</p>
              <div className="flex flex-wrap gap-4">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" checked={searchNew} onChange={(e) => setSearchNew(e.target.checked)} className="w-5 h-5 accent-[#0f766e]" />
                  <span className="text-sm font-bold">新品を調査する</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" checked={searchUsed} onChange={(e) => setSearchUsed(e.target.checked)} className="w-5 h-5 accent-[#b45309]" />
                  <span className="text-sm font-bold">中古品を調査する</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" checked={searchMarketplace} onChange={(e) => setSearchMarketplace(e.target.checked)} className="w-5 h-5 accent-[#0284c7]" />
                  <span className="text-sm font-bold">フリマを調査する（定額＋入札）</span>
                </label>
              </div>
              <p className="text-[11px] text-[var(--dim)] mt-1.5">中古は楽天中古・中古ショップなどを探します。フリマはメルカリ・ラクマ・PayPayフリマ・Yahoo!フリマと、ヤフオクの出品が対象です。ヤフオクは<span className="font-bold">即決価格がある出品は定額出品として即決価格で出し、即決価格が無い入札のみの出品は入札出品として現在の入札価格と終了日時で出します（同じ出品は重複させません）。定額・入札どちらの出品も、状態情報で新品と判断できる根拠があるものだけ新品とし、それ以外はすべて中古として、新品・中古の区分に入れます</span>。売り切れ出品も除きます。調査結果と店舗価格は新品・中古でフィルタできます。</p>
              {condErr && <p className="text-xs text-[var(--accent)] mt-1.5">{condErr}</p>}
            </div>
            <div>
              <label htmlFor="pf-kakaku" className={labelCls}>価格.comの商品ページURL（任意・空欄なら自動で探します）</label>
              <input id="pf-kakaku" {...FIELDS.createProduct.kakakuUrl} className={inputCls} value={kakakuUrl} onChange={(e) => setKakakuUrl(e.target.value)} placeholder="https://kakaku.com/item/K000…" />
              <p className="text-[11px] text-[var(--dim)] mt-1">価格.comに掲載がある商品は、掲載店舗ごとの価格情報（店舗名・価格・送料・在庫/発送目安・店舗ページへのリンク）を自動で取り込みます。取り込むのは価格情報だけで、商品の説明文などは取り込みません。新品を調査するときに合わせて実行されます。</p>
            </div>
            {priceInterval !== 0 && (
              <>
                <div className="border-t border-[var(--border)] pt-3 space-y-2">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input type="checkbox" checked={notifyEnabled} onChange={(e) => setNotifyEnabled(e.target.checked)} className="w-5 h-5 accent-[#0f766e]" />
                    <span className="text-sm font-bold">通知する（通知タブに表示）</span>
                  </label>
                  {notifyEnabled && (
                    <div className="pl-7 space-y-2.5">
                      <label className="flex items-center gap-2 cursor-pointer">
                        <input type="checkbox" checked={notifyOnTarget} onChange={(e) => setNotifyOnTarget(e.target.checked)} className="w-4 h-4 accent-[#0f766e]" />
                        <span className="text-sm">目標価格を下回ったら通知</span>
                      </label>
                      <label className="flex items-center gap-2 cursor-pointer">
                        <input type="checkbox" checked={notifyOnPriceDrop} onChange={(e) => setNotifyOnPriceDrop(e.target.checked)} className="w-4 h-4 accent-[#0f766e]" />
                        <span className="text-sm">前回より安くなったら通知</span>
                      </label>
                      {notifyOnPriceDrop && (
                        <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5">
                          <p className="text-xs font-bold mb-2">値下がり通知のしきい値（空欄なら少しでも下がれば通知）</p>
                          <div className="grid grid-cols-2 gap-2">
                            <div>
                              <label htmlFor="pf-drop-amt" className={labelCls}>金額：これ以上安くなったら</label>
                              <div className="flex items-center gap-1">
                                <input id="pf-drop-amt" inputMode="numeric" className={`${inputCls} num`} value={dropAmount} onChange={(e) => setDropAmount(e.target.value)} placeholder="例：5000" />
                                <span className="text-xs text-[var(--dim)]">円</span>
                              </div>
                            </div>
                            <div>
                              <label htmlFor="pf-drop-pct" className={labelCls}>割合：これ以上安くなったら</label>
                              <div className="flex items-center gap-1">
                                <input id="pf-drop-pct" inputMode="numeric" className={`${inputCls} num`} value={dropPercent} onChange={(e) => setDropPercent(e.target.value)} placeholder="例：5" />
                                <span className="text-xs text-[var(--dim)]">%</span>
                              </div>
                            </div>
                          </div>
                          <p className="text-[11px] text-[var(--dim)] mt-2">両方入れた場合は、どちらか一方を満たせば通知します。通知には「前回 ¥○○ → 今回 ¥○○（−¥○○／−○%）」と差額が入ります。</p>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
          <div className="rounded-lg bg-[var(--teal-soft)] px-3 py-3 space-y-3">
            <p className="text-sm font-black">入荷チェック</p>
            <div>
              <label htmlFor="pf-stock-interval" className={labelCls}>入荷チェックの間隔（「無効」を選ぶとチェックしません）</label>
              <select id="pf-stock-interval" className={inputCls} value={stockInterval} onChange={(e) => setStockInterval(Number(e.target.value))}>
                {INTERVAL_WITH_DISABLED.map((o) => <option key={o.minutes} value={o.minutes}>{o.label}</option>)}
              </select>
              <p className="text-[11px] text-[var(--dim)] mt-1">入荷だけ見たいときは、上の価格調査を「無効」にして、ここだけ間隔を選んでください。</p>
            </div>
            <div>
              <label htmlFor="pf-stock-url" className={labelCls}>監視する商品ページURL{stockInterval !== 0 ? " *" : "（有効にする場合は必須）"}</label>
              <input id="pf-stock-url" {...FIELDS.createProduct.stockUrl} className={inputCls} value={stockUrl} onChange={(e) => setStockUrl(e.target.value)} placeholder="https://www.yodobashi.com/product/…" />
            </div>
            <div>
              <label htmlFor="pf-stock-label" className={labelCls}>ラベル（店舗名など・空欄ならURLのドメイン）</label>
              <input id="pf-stock-label" {...FIELDS.createProduct.stockLabel} className={inputCls} value={stockLabel} onChange={(e) => setStockLabel(e.target.value)} placeholder="例：ヨドバシ.com" />
            </div>
            {stockErr && <p className="text-xs text-[var(--accent)]">{stockErr}</p>}
            {primaryWatch && watchCount > 1 && (
              <p className="text-[11px] text-[var(--dim)]">この商品には入荷監視が{watchCount}件あります。ここでは代表の1件（{primaryWatch.label}）を編集します。残りは「入荷監視」タブで変更できます。</p>
            )}
            {initial && primaryWatch && (
              <p className="text-[11px] text-[var(--dim)]">URLを空にして保存すると、この代表の入荷チェックは削除されます。間隔を「無効」にすると、URLを残したまま止められます。</p>
            )}
            {!initial && (
              <p className="text-[11px] text-[var(--dim)]">URLを入れて間隔を選ぶと、登録と同時に入荷監視が作られます。間隔が「無効」の間はチェックしませんが、URLは保存されます。監視エリアはMuseが自動で特定します。</p>
            )}
          </div>
          {error && <p className="text-sm text-[var(--accent)]">{error}</p>}
          <div className="flex gap-2 pt-1">
            <button type="button" onClick={onClose} className="flex-1 rounded-lg border border-[var(--border)] py-2.5 text-sm font-bold">キャンセル</button>
            <button type="submit" disabled={saving} className="flex-1 rounded-lg bg-[var(--accent)] text-white py-2.5 text-sm font-black disabled:opacity-50">{saving ? "保存中…" : initial ? "更新する" : "追加する"}</button>
          </div>
        </div>
      </form>
    </div>
  );
}

/* ---------------- Offer Form ---------------- */
type OfferPrefill = { store: string; price: string; url: string; note: string; condition?: string; isMarketplace?: boolean; isBid?: boolean; endsAt?: string | null };
function OfferForm({
  productName, initial, prefill, onClose, onSave, saving, error,
}: {
  productName: string;
  initial: Offer | null;
  prefill: OfferPrefill | null;
  onClose: () => void;
  onSave: (v: { store: string; price: number; shipping: number; points: number; coupon: number; url: string; note: string; inStock: boolean; condition: PriceConditionKey; isMarketplace: boolean; isBid: boolean; endsAt: string | null }) => void;
  saving: boolean;
  error: string | null;
}) {
  const [store, setStore] = useState(initial?.store ?? prefill?.store ?? "");
  const [condition, setCondition] = useState<PriceConditionKey>(initial?.condition === "used" || prefill?.condition === "used" ? "used" : "new");
  // フリマ由来の出品か（新品／中古の区分で登録するときに由来を残す）
  const [isMarketplace, setIsMarketplace] = useState<boolean>(initial ? isMarketplaceOrigin(initial) : prefill ? (prefill.isMarketplace ?? false) : false);
  // 出品形式（定額／入札）。区分ではなく出品ごとの属性で、入札価格は最安の数字に含めない
  const [isBid, setIsBid] = useState<boolean>(initial?.isBid ?? prefill?.isBid ?? false);
  // 入札出品の終了日時（datetime-local入力用に、保存タイムゾーンの壁時計へ変換。
  // 保存タイムゾーンが無い場合だけ端末のローカル時刻にフォールバック）
  const toLocalInput = (iso: string | null | undefined): string => {
    if (!iso) return "";
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return "";
    const pad = (n: number) => String(n).padStart(2, "0");
    if (savedTimeZone) {
      try {
        const p = zonedParts(d, savedTimeZone);
        return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
      } catch {
        // 保存タイムゾーンで変換できない場合は端末ローカル時刻にフォールバック
      }
    }
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  const [endsAt, setEndsAt] = useState(toLocalInput(initial?.endsAt ?? prefill?.endsAt ?? null));
  const [price, setPrice] = useState(initial ? String(initial.price) : prefill?.price ?? "");
  const [shipping, setShipping] = useState(initial ? String(initial.shipping) : "0");
  const [points, setPoints] = useState(initial ? String(initial.points) : "0");
  const [coupon, setCoupon] = useState(initial ? String(initial.coupon) : "0");
  const [url, setUrl] = useState(initial?.url ?? prefill?.url ?? "");
  const [note, setNote] = useState(initial?.note ?? prefill?.note ?? "");
  const [inStock, setInStock] = useState(initial?.inStock ?? true);
  const [err, setErr] = useState("");
  const eff = (parseNum(price) ?? 0) + (parseNum(shipping) ?? 0) - (parseNum(coupon) ?? 0) - (parseNum(points) ?? 0);
  function submit(e: FormEvent) {
    e.preventDefault();
    if (!store.trim()) { setErr("店舗名を入力してください"); return; }
    const p = parseNum(price);
    if (p == null || p < 0) { setErr("本体価格を入力してください"); return; }
    onSave({ store: store.trim(), price: p, shipping: parseNum(shipping) ?? 0, points: parseNum(points) ?? 0, coupon: parseNum(coupon) ?? 0, url: url.trim(), note: note.trim(), inStock, condition, isMarketplace: isBid ? true : isMarketplace, isBid, endsAt: isBid && endsAt ? localInputToIso(endsAt) : null });
  }
  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50 sm:p-4" role="dialog" aria-label="店舗価格を追加・編集">
      <form onSubmit={submit} className="w-full max-w-lg max-h-[92vh] overflow-y-auto rounded-t-2xl sm:rounded-2xl bg-[var(--surface)] p-5 shadow-xl">
        <div className="flex items-center justify-between mb-1">
          <h2 className="text-lg font-black">{initial ? "店舗価格を編集" : "店舗価格を追加"}</h2>
          <button type="button" onClick={onClose} aria-label="閉じる" className="px-3 text-xl leading-none">×</button>
        </div>
        <p className="text-xs text-[var(--dim)] mb-4">{productName}</p>
        <div className="space-y-3">
          <div>
            <label htmlFor="of-store" className={labelCls}>店舗 *</label>
            <input id="of-store" {...FIELDS.addOffer.store} className={inputCls} value={store} onChange={(e) => setStore(e.target.value)} placeholder="例：ヨドバシ.com" />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="of-price" className={labelCls}>本体価格（税込・円）*</label>
              <input id="of-price" inputMode="numeric" className={`${inputCls} num`} value={price} onChange={(e) => setPrice(e.target.value)} />
            </div>
            <div>
              <label htmlFor="of-ship" className={labelCls}>送料（円）</label>
              <input id="of-ship" inputMode="numeric" className={`${inputCls} num`} value={shipping} onChange={(e) => setShipping(e.target.value)} />
            </div>
            <div>
              <label htmlFor="of-coupon" className={labelCls}>クーポン割引（円）</label>
              <input id="of-coupon" inputMode="numeric" className={`${inputCls} num`} value={coupon} onChange={(e) => setCoupon(e.target.value)} />
            </div>
            <div>
              <label htmlFor="of-points" className={labelCls}>ポイント還元（円相当）</label>
              <input id="of-points" inputMode="numeric" className={`${inputCls} num`} value={points} onChange={(e) => setPoints(e.target.value)} />
            </div>
          </div>
          <div className="rounded-lg bg-[var(--accent-soft)] px-3 py-2 flex items-baseline justify-between">
            <span className="text-xs font-bold">実質価格 ＝ 本体＋送料−クーポン−ポイント</span>
            <span className="num text-xl font-bold text-[var(--accent)]">{yen(eff)}</span>
          </div>
          <div>
            <label htmlFor="of-url" className={labelCls}>商品ページURL</label>
            <input id="of-url" {...FIELDS.addOffer.url} className={inputCls} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…" />
          </div>
          <div>
            <label htmlFor="of-note" className={labelCls}>メモ</label>
            <input id="of-note" {...FIELDS.addOffer.note} className={inputCls} value={note} onChange={(e) => setNote(e.target.value)} />
          </div>
          <div>
            <label htmlFor="of-condition" className={labelCls}>区分（状態）</label>
            <select id="of-condition" className={inputCls} value={condition} onChange={(e) => setCondition(e.target.value as PriceConditionKey)}>
              <option value="new">新品</option>
              <option value="used">中古品</option>
            </select>
            <p className="text-[11px] text-[var(--dim)] mt-1">フリマの出品は、新品と判断できる根拠があるものだけ「新品」を選び、それ以外は「中古品」にしてください。フリマの出品は下の「フリマの出品」もONにして由来を残してください。</p>
          </div>
          <div>
            <label htmlFor="of-format" className={labelCls}>出品形式</label>
            <select id="of-format" className={inputCls} value={isBid ? "bid" : "fixed"} onChange={(e) => setIsBid(e.target.value === "bid")}>
              <option value="fixed">定額（即決・固定価格で買える）</option>
              <option value="bid">入札（競り形式）</option>
            </select>
            {isBid && <p className="text-[11px] text-[var(--dim)] mt-1">本体価格には現在の入札価格を入れてください。入札価格は最安の数字には含めず、詳細にだけ表示します（終了まで変動します）。即決価格がある出品は「定額」で登録し、重複させません。</p>}
          </div>
          {!isBid && (
            <label className="flex items-start gap-2 cursor-pointer">
              <input type="checkbox" checked={isMarketplace} onChange={(e) => setIsMarketplace(e.target.checked)} className="w-5 h-5 mt-0.5 accent-[#0284c7]" />
              <span>
                <span className="text-sm font-bold block">フリマの出品</span>
                <span className="text-[11px] text-[var(--dim)] block mt-0.5">ヤフオクの即決価格つき出品や、Yahoo!フリマ・メルカリ・ラクマ等の定額出品の場合はONにしてください。新品／中古の区分に入れて表示し、出品元バッジが付きます。「最安の表示」でフリマ由来をOFFにすると、この価格も一緒に隠れます。</span>
              </span>
            </label>
          )}
          {isBid && (
            <div>
              <label htmlFor="of-ends" className={labelCls}>入札終了日時</label>
              <input id="of-ends" type="datetime-local" className={inputCls} value={endsAt} onChange={(e) => setEndsAt(e.target.value)} />
            </div>
          )}
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" checked={inStock} onChange={(e) => setInStock(e.target.checked)} className="w-5 h-5 accent-[#0f766e]" />
            <span className="text-sm font-bold">在庫あり</span>
          </label>
          {(err || error) && <p className="text-sm text-[var(--accent)]">{err || error}</p>}
          <div className="flex gap-2 pt-1">
            <button type="button" onClick={onClose} className="flex-1 rounded-lg border border-[var(--border)] py-2.5 text-sm font-bold">キャンセル</button>
            <button type="submit" disabled={saving} className="flex-1 rounded-lg bg-[var(--accent)] text-[var(--on-accent)] py-2.5 text-sm font-black disabled:opacity-50">{saving ? "保存中…" : "保存する"}</button>
          </div>
        </div>
      </form>
    </div>
  );
}

/* ---------------- Page Watch Form ---------------- */
type PageWatchFormValues = {
  productId: number; label: string; url: string; includeKeywords: string; excludeKeywords: string;
  enabled: boolean; intervalMinutes: number; notifyEnabled: boolean; notifyOnInStock: boolean; notifyOnAnyChange: boolean; autoFocus: boolean;
};
function PageWatchForm({
  initial, presetProductId, presetLabel, presetUrl, products, onClose, onSave, saving, error,
}: {
  initial: PageWatch | null;
  presetProductId: number | null;
  presetLabel?: string;
  presetUrl?: string;
  products: Product[];
  onClose: () => void;
  onSave: (v: PageWatchFormValues) => void;
  saving: boolean;
  error: string | null;
}) {
  const [productId, setProductId] = useState<number>(initial?.productId ?? presetProductId ?? products[0]?.id ?? 0);
  const [label, setLabel] = useState(initial?.label ?? presetLabel ?? "");
  const [url, setUrl] = useState(initial?.url ?? presetUrl ?? "");
  const [includeKeywords, setIncludeKeywords] = useState(initial?.includeKeywords ?? "");
  const [excludeKeywords, setExcludeKeywords] = useState(initial?.excludeKeywords ?? "");
  // 入荷チェック：0 = 無効、それ以外は間隔（分）。有効/無効はこの選択だけで決める
  const [intervalSelection, setIntervalSelection] = useState<number>(initial ? (initial.enabled ? initial.intervalMinutes : 0) : 30);
  const [notifyEnabled, setNotifyEnabled] = useState(initial?.notifyEnabled ?? true);
  const [notifyOnInStock, setNotifyOnInStock] = useState(initial?.notifyOnInStock ?? true);
  const [notifyOnAnyChange, setNotifyOnAnyChange] = useState(initial?.notifyOnAnyChange ?? false);
  const [autoFocus, setAutoFocus] = useState(initial?.autoFocus ?? true);
  const [err, setErr] = useState("");
  function submit(e: FormEvent) {
    e.preventDefault();
    if (!productId) { setErr("紐づける商品を選んでください。先に商品を登録してください。"); return; }
    if (!label.trim()) { setErr("ラベル（店舗名など）を入力してください"); return; }
    if (!url.trim() || !/^https?:\/\//i.test(url.trim())) { setErr("URLは https:// で始まる形で入力してください"); return; }
    onSave({
      productId, label: label.trim(), url: url.trim(), includeKeywords: includeKeywords.trim(), excludeKeywords: excludeKeywords.trim(),
      enabled: intervalSelection !== 0,
      intervalMinutes: intervalSelection === 0 ? (initial?.intervalMinutes ?? 30) : intervalSelection,
      notifyEnabled, notifyOnInStock, notifyOnAnyChange, autoFocus,
    });
  }
  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50 sm:p-4" role="dialog" aria-label={initial ? "入荷監視を編集" : "入荷監視を追加"}>
      <form onSubmit={submit} className="w-full max-w-lg max-h-[92vh] overflow-y-auto rounded-t-2xl sm:rounded-2xl bg-[var(--surface)] p-5 shadow-xl">
        <div className="flex items-center justify-between mb-1">
          <h2 className="text-lg font-black">{initial ? "入荷監視を編集" : "入荷監視を追加"}</h2>
          <button type="button" onClick={onClose} aria-label="閉じる" className="px-3 text-xl leading-none">×</button>
        </div>
        <p className="text-xs text-[var(--dim)] mb-4">商品ページを定期的に開いて在庫状態を判定します。監視する範囲は指定しなくて大丈夫です。価格・在庫・購入ボタンが集まる部分をMuseが自動で特定し、その部分の変化だけを見ます（広告やおすすめ欄の変化には反応しません）。</p>
        <div className="space-y-3">
          <div>
            <label htmlFor="pw-product" className={labelCls}>紐づける商品 *</label>
            <select id="pw-product" className={inputCls} value={productId} onChange={(e) => setProductId(Number(e.target.value))}>
              {products.length === 0 && <option value={0}>（商品がまだありません）</option>}
              {products.map((p) => <option key={p.id} value={p.id}>{p.name}{normalizeStatus(p.status) === "archived" ? "（アーカイブ中）" : ""}</option>)}
            </select>
            {(() => {
              const sel = products.find((p) => p.id === productId);
              return sel && normalizeStatus(sel.status) === "archived" ? (
                <p className="text-[11px] text-[var(--dim)] mt-1">この商品はアーカイブ中です。監視は保存できますが、アクティブに戻すまで入荷チェックは行いません。</p>
              ) : null;
            })()}
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="pw-label" className={labelCls}>ラベル（店舗名など）*</label>
              <input id="pw-label" {...FIELDS.createPageWatch.label} className={inputCls} value={label} onChange={(e) => setLabel(e.target.value)} placeholder="例：ヨドバシ.com" />
            </div>
            <div>
              <label htmlFor="pw-interval" className={labelCls}>入荷チェックの間隔（価格とは別・無効も選べます）</label>
              <select id="pw-interval" className={inputCls} value={intervalSelection} onChange={(e) => setIntervalSelection(Number(e.target.value))}>
                {INTERVAL_WITH_DISABLED.map((o) => <option key={o.minutes} value={o.minutes}>{o.label}</option>)}
              </select>
            </div>
          </div>
          <div>
            <label htmlFor="pw-url" className={labelCls}>監視する商品ページURL *</label>
            <input id="pw-url" {...FIELDS.createPageWatch.url} className={inputCls} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://www.yodobashi.com/product/…" />
          </div>
          <div className="rounded-lg bg-[var(--teal-soft)] px-3 py-3 space-y-2">
            <label className="flex items-start gap-2 cursor-pointer">
              <input type="checkbox" checked={autoFocus} onChange={(e) => setAutoFocus(e.target.checked)} className="w-5 h-5 mt-0.5 accent-[#0f766e]" />
              <span>
                <span className="text-sm font-bold block">監視エリアを自動で特定する（推奨）</span>
                <span className="text-[11px] text-[var(--dim)] block mt-0.5">チェックのたびに、価格・在庫表示・購入ボタンの周辺を自動で選び直します。特定したエリアは入荷監視タブで確認でき、合わないときはOFFにしてページ全体の監視に切り替えられます。</span>
              </span>
            </label>
            {initial?.focusLabel && (
              <p className="text-[11px] font-bold text-[var(--teal)]">現在の判定：{initial.focusLabel}</p>
            )}
          </div>
          <div className="rounded-lg bg-[var(--surface2)] px-3 py-3 space-y-2.5">
            <p className="text-[11px] text-[var(--dim)]">有効／無効は上の「入荷チェックの間隔」で決まります（無効＝チェックしません）。</p>
            <label className="flex items-center gap-2 cursor-pointer">
              <input type="checkbox" checked={notifyEnabled} onChange={(e) => setNotifyEnabled(e.target.checked)} className="w-5 h-5 accent-[#0f766e]" />
              <span className="text-sm font-bold">通知する（通知タブに表示）</span>
            </label>
            {notifyEnabled && (
              <div className="pl-7 space-y-1.5">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" checked={notifyOnInStock} onChange={(e) => setNotifyOnInStock(e.target.checked)} className="w-4 h-4 accent-[#0f766e]" />
                  <span className="text-sm">「在庫なし → 入荷の可能性あり」で通知</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" checked={notifyOnAnyChange} onChange={(e) => setNotifyOnAnyChange(e.target.checked)} className="w-4 h-4 accent-[#0f766e]" />
                  <span className="text-sm">監視エリアの内容が変わったら通知（差分つき）</span>
                </label>
              </div>
            )}
          </div>
          <details className="rounded-lg border border-[var(--border)] px-3 py-2.5">
            <summary className="text-xs font-bold cursor-pointer">詳細設定：判定キーワードの上書き（通常は不要）</summary>
            <div className="space-y-3 mt-3">
              <div>
                <label htmlFor="pw-in" className={labelCls}>入荷と判定するキーワード（カンマ区切り・空欄なら標準）</label>
                <textarea id="pw-in" {...FIELDS.createPageWatch.includeKeywords} className={inputCls} rows={2} value={includeKeywords} onChange={(e) => setIncludeKeywords(e.target.value)} placeholder="在庫あり, カートに入れる, 購入する" />
              </div>
              <div>
                <label htmlFor="pw-out" className={labelCls}>在庫なしと判定するキーワード（カンマ区切り・空欄なら標準）</label>
                <textarea id="pw-out" {...FIELDS.createPageWatch.excludeKeywords} className={inputCls} rows={2} value={excludeKeywords} onChange={(e) => setExcludeKeywords(e.target.value)} placeholder="在庫なし, 売り切れ, 入荷待ち" />
              </div>
            </div>
          </details>
          <p className="text-[11px] text-[var(--dim)]">初回チェックは基準として記録し、通知は2回目以降の変化から送ります。JavaScript描画やログインが必要なページは取得エラーとして表示されます。</p>
          {(err || error) && <p className="text-sm text-[var(--accent)]">{err || error}</p>}
          <div className="flex gap-2 pt-1">
            <button type="button" onClick={onClose} className="flex-1 rounded-lg border border-[var(--border)] py-2.5 text-sm font-bold">キャンセル</button>
            <button type="submit" disabled={saving} className="flex-1 rounded-lg bg-[var(--teal)] text-white py-2.5 text-sm font-black disabled:opacity-50">{saving ? "保存中…" : initial ? "更新する" : "追加する"}</button>
          </div>
        </div>
      </form>
    </div>
  );
}

/* ---------------- History mini chart ----------------
   推移も新品・中古を分けて描く。区分別の記録が2件未満のときだけ、
   区分を分けていない過去の記録をその旨を明記して表示する。 */
function HistorySeries({ label, barCls, pts }: { label: string; barCls: string; pts: { id: number; date: string; price: number; store: string | null }[] }) {
  if (pts.length < 2) return null;
  const vals = pts.map((h) => h.price);
  const min = Math.min(...vals);
  const max = Math.max(...vals);
  const range = Math.max(1, max - min);
  return (
    <div className="mt-2 first:mt-0">
      <p className="text-[11px] font-bold text-[var(--dim)] mb-1">{label}</p>
      <div className="flex items-end gap-[3px] h-10" aria-label={`${label} ${pts.length}件、最安 ${yen(min)}、最高 ${yen(max)}`}>
        {pts.slice(-30).map((h) => {
          const height = 18 + ((h.price - min) / range) * 82;
          return <div key={h.id} title={`${h.date}: ${yen(h.price)}（${h.store ?? ""}）`} className={`flex-1 min-w-[4px] rounded-t-sm opacity-80 ${barCls}`} style={{ height: `${height}%` }} />;
        })}
      </div>
      <div className="flex justify-between text-[11px] text-[var(--dim)] num mt-1">
        <span>{pts[0]?.date} {yen(pts[0]?.price)}</span>
        <span>{pts[pts.length - 1]?.date} {yen(pts[pts.length - 1]?.price)}</span>
      </div>
    </div>
  );
}
function HistoryChart({ history, sel }: { history: Product["history"]; sel: BestSelection }) {
  // 価格推移は新品／中古ごとに記録する（どちらも定額出品だけの最安）。
  // 入札価格は変動するため記録せず、現在の表示のみに使う。
  const newPts = history.filter((h) => h.bestNewEffectivePrice != null).map((h) => ({ id: h.id, date: h.recordedDate, price: h.bestNewEffectivePrice as number, store: h.bestNewStore }));
  const usedPts = history.filter((h) => h.bestUsedEffectivePrice != null).map((h) => ({ id: h.id, date: h.recordedDate, price: h.bestUsedEffectivePrice as number, store: h.bestUsedStore }));
  const showNew = sel.conditions.has("new") && newPts.length >= 2;
  const showUsed = sel.conditions.has("used") && usedPts.length >= 2;
  if (showNew || showUsed) {
    return (
      <div className="mt-3">
        {showNew && <HistorySeries label="新品最安の推移（日次・定額のみ）" barCls="bg-[var(--teal)]" pts={newPts} />}
        {showUsed && <HistorySeries label="中古最安の推移（日次・定額のみ）" barCls="bg-amber-500" pts={usedPts} />}
      </div>
    );
  }
  // 区分別の記録がまだ貯まっていない場合は、過去の混在記録をその旨を明記して出す
  const legacyPts = history.filter((h) => h.bestEffectivePrice != null).map((h) => ({ id: h.id, date: h.recordedDate, price: h.bestEffectivePrice as number, store: h.bestStore }));
  if (legacyPts.length < 2) return null;
  return (
    <div className="mt-3">
      <HistorySeries label="最安値の推移（日次・新品／中古を分けていない過去の記録）" barCls="bg-[var(--teal)]" pts={legacyPts} />
    </div>
  );
}

/* ---------------- Per-product watch & notify settings (collapsible) ---------------- */
function NotifySettings({
  product, onSave, saving,
}: {
  product: Product;
  onSave: (v: { id: number; watch: boolean; watchIntervalMinutes: number; notifyEnabled: boolean; notifyOnTarget: boolean; notifyOnPriceDrop: boolean; notifyDropAmount: number | null; notifyDropPercent: number | null; searchNew: boolean; searchUsed: boolean; searchMarketplace: boolean }) => void;
  saving: boolean;
}) {
  // 価格調査：0 = 無効、それ以外は間隔（分）
  const [interval, setInterval] = useState(product.watch ? product.watchIntervalMinutes : 0);
  const [searchNew, setSearchNew] = useState(product.searchNew);
  const [searchUsed, setSearchUsed] = useState(product.searchUsed);
  const [searchMarketplace, setSearchMarketplace] = useState(product.searchMarketplace);
  const [notifyEnabled, setNotifyEnabled] = useState(product.notifyEnabled);
  const [onTarget, setOnTarget] = useState(product.notifyOnTarget);
  const [onDrop, setOnDrop] = useState(product.notifyOnPriceDrop);
  const [amt, setAmt] = useState(product.notifyDropAmount != null ? String(product.notifyDropAmount) : "");
  const [pct, setPct] = useState(product.notifyDropPercent != null ? String(product.notifyDropPercent) : "");
  const amtVal = parseNum(amt);
  const pctVal = parseNum(pct);
  const priceEnabled = interval !== 0;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <label className="text-xs font-bold" htmlFor={`ns-interval-${product.id}`}>価格調査の間隔</label>
        <select id={`ns-interval-${product.id}`} className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-xs font-bold" value={interval} onChange={(e) => setInterval(Number(e.target.value))}>
          {INTERVAL_WITH_DISABLED.map((o) => <option key={o.minutes} value={o.minutes}>{o.label}</option>)}
        </select>
        <span className="text-[11px] text-[var(--dim)]">{priceEnabled ? `次回調査：${product.nextCheckAt ? fmtDate(product.nextCheckAt) : "—"}` : "価格調査は無効です（入荷チェックとは別に設定できます）"}</span>
      </div>
      <div className="flex flex-wrap items-center gap-4">
        <span className="text-xs font-bold">調査対象</span>
        <label className="flex items-center gap-1.5 cursor-pointer">
          <input type="checkbox" checked={searchNew} onChange={(e) => setSearchNew(e.target.checked)} className="w-4 h-4 accent-[#0f766e]" aria-label={`${product.name}の新品調査`} />
          <span className="text-sm font-bold">新品</span>
        </label>
        <label className="flex items-center gap-1.5 cursor-pointer">
          <input type="checkbox" checked={searchUsed} onChange={(e) => setSearchUsed(e.target.checked)} className="w-4 h-4 accent-[#b45309]" aria-label={`${product.name}の中古調査`} />
          <span className="text-sm font-bold">中古品</span>
        </label>
        <label className="flex items-center gap-1.5 cursor-pointer">
          <input type="checkbox" checked={searchMarketplace} onChange={(e) => setSearchMarketplace(e.target.checked)} className="w-4 h-4 accent-[#0284c7]" aria-label={`${product.name}のフリマ調査`} />
          <span className="text-sm font-bold">フリマ（定額＋入札）</span>
        </label>
        {!searchNew && !searchUsed && !searchMarketplace && <span className="text-[11px] text-[var(--accent)] font-bold">どれかはONにしてください</span>}
      </div>
      {priceEnabled && (<>
      <label className="flex items-center gap-2 cursor-pointer">
        <input type="checkbox" checked={notifyEnabled} onChange={(e) => setNotifyEnabled(e.target.checked)} className="w-4 h-4 accent-[#0f766e]" />
        <span className="text-sm font-bold">通知する</span>
      </label>
      {notifyEnabled && (
        <div className="pl-6 space-y-2">
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" checked={onTarget} onChange={(e) => setOnTarget(e.target.checked)} className="w-4 h-4 accent-[#0f766e]" />
            <span className="text-sm">目標価格（{yen(product.targetPrice)}）を下回ったら通知</span>
          </label>
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" checked={onDrop} onChange={(e) => setOnDrop(e.target.checked)} className="w-4 h-4 accent-[#0f766e]" />
            <span className="text-sm">前回より安くなったら通知</span>
          </label>
          {onDrop && (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="font-bold">しきい値：</span>
              <label className="flex items-center gap-1">
                <input aria-label={`${product.name}の値下がり通知金額しきい値`} inputMode="numeric" className="w-24 rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 num" value={amt} onChange={(e) => setAmt(e.target.value)} placeholder="金額なし" />
                円以上
              </label>
              <span className="text-[var(--dim)]">または</span>
              <label className="flex items-center gap-1">
                <input aria-label={`${product.name}の値下がり通知割合しきい値`} inputMode="numeric" className="w-16 rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 num" value={pct} onChange={(e) => setPct(e.target.value)} placeholder="％なし" />
                %以上
              </label>
              <span className="text-[var(--dim)]">（空欄なら少しでも下がれば通知）</span>
            </div>
          )}
          {product.lastCandidatePrice != null && (
            <p className="text-[11px] text-[var(--dim)]">前回チェック時の候補最安：<span className="num font-bold">{yen(product.lastCandidatePrice)}</span>（次回はこれとの差額・割合で判定します）</p>
          )}
        </div>
      )}
      </>)}
      <button
        onClick={() => onSave({
          id: product.id, watch: priceEnabled, watchIntervalMinutes: priceEnabled ? interval : product.watchIntervalMinutes,
          notifyEnabled, notifyOnTarget: onTarget, notifyOnPriceDrop: onDrop,
          notifyDropAmount: amtVal != null && amtVal >= 100 ? amtVal : null,
          notifyDropPercent: pctVal != null && pctVal >= 1 && pctVal <= 90 ? pctVal : null,
          searchNew, searchUsed, searchMarketplace,
        })}
        disabled={saving}
        className={btnGhost}
      >
        {saving ? "保存中…" : "価格調査の設定を保存"}
      </button>
    </div>
  );
}

/* ---------------- Diff view for a page-watch check ---------------- */
function DiffView({ check }: { check: PageWatchCheck }) {
  const hasDiff = check.diffAdded.length > 0 || check.diffRemoved.length > 0;
  if (!check.prevFocusSnippet && !hasDiff) {
    return <p className="text-[11px] text-[var(--dim)]">前回の記録がないため差分はありません（初回は基準として記録されます）。</p>;
  }
  return (
    <div className="space-y-2">
      {hasDiff ? (
        <div className="space-y-1.5">
          {check.diffAdded.length > 0 && (
            <p className="text-xs leading-relaxed">
              <span className="font-black text-emerald-700 dark:text-emerald-300 mr-1">＋ 増えた語句</span>
              {check.diffAdded.map((t) => <span key={t} className="inline-block rounded bg-emerald-100 dark:bg-emerald-900/50 px-1.5 py-0.5 mr-1 mb-1 font-bold">{t}</span>)}
            </p>
          )}
          {check.diffRemoved.length > 0 && (
            <p className="text-xs leading-relaxed">
              <span className="font-black text-red-700 dark:text-red-300 mr-1">− 消えた語句</span>
              {check.diffRemoved.map((t) => <span key={t} className="inline-block rounded bg-red-100 dark:bg-red-900/50 px-1.5 py-0.5 mr-1 mb-1 font-bold line-through decoration-red-400">{t}</span>)}
            </p>
          )}
        </div>
      ) : (
        <p className="text-xs font-bold text-[var(--teal)]">監視エリアに語句レベルの変化はありませんでした。</p>
      )}
      {(check.prevFocusSnippet || check.focusSnippet) && (
        <div className="grid sm:grid-cols-2 gap-2">
          <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2">
            <p className="text-[11px] font-black text-[var(--dim)] mb-1">前回の監視エリア</p>
            <p className="text-[11px] leading-relaxed line-clamp-6">{check.prevFocusSnippet ?? "（記録なし）"}</p>
          </div>
          <div className="rounded-lg border border-[var(--teal)]/40 bg-[var(--surface)] px-2.5 py-2">
            <p className="text-[11px] font-black text-[var(--teal)] mb-1">今回の監視エリア</p>
            <p className="text-[11px] leading-relaxed line-clamp-6">{check.focusSnippet ?? "（取得なし）"}</p>
          </div>
        </div>
      )}
    </div>
  );
}

/* ---------------- Page watch card (入荷監視タブ) ---------------- */
function WatchCard({
  watch, productArchived, onCheck, checking, onToggleEnabled, onChangeInterval, onToggleAutoFocus, onEdit, onDelete, onViewScreenshot,
}: {
  watch: PageWatch;
  productArchived: boolean;
  onCheck: (id: number) => void;
  checking: boolean;
  onToggleEnabled: (w: PageWatch) => void;
  onChangeInterval: (w: PageWatch, selection: number) => void;
  onToggleAutoFocus: (w: PageWatch) => void;
  onEdit: (w: PageWatch) => void;
  onDelete: (w: PageWatch) => void;
  onViewScreenshot: (url: string, label: string) => void;
}) {
  const [showHistory, setShowHistory] = useState(false);
  const [showLatestDiff, setShowLatestDiff] = useState(false);
  const [showFocusDetail, setShowFocusDetail] = useState(false);
  const info = watchStatusInfo(watch.lastStatus);
  const latest = watch.checks[0] ?? null;
  const prev = watch.checks[1] ?? null;
  return (
    <article className={`rounded-xl bg-[var(--surface)] border overflow-hidden ${watch.lastStatus === "in_stock" ? "border-emerald-300" : "border-[var(--border)]"}`}>
      <div className="p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5 mb-1.5">
              <span className={`text-[11px] font-black rounded-full border px-2 py-0.5 ${info.cls}`}>{info.dot} {info.label}</span>
              <span className="text-[11px] font-bold text-[var(--dim)]">{watch.enabled ? intervalLabel(watch.intervalMinutes) : "無効"}</span>
              {productArchived && <span className="text-[11px] font-black rounded-full border border-[var(--border)] bg-[var(--surface2)] text-[var(--dim)] px-2 py-0.5">アーカイブ中（チェック停止）</span>}
            </div>
            <div className="flex flex-wrap items-center gap-2 mb-1.5">
              <label className="text-[11px] font-bold" htmlFor={`wc-interval-${watch.id}`}>入荷チェックの間隔</label>
              <select
                id={`wc-interval-${watch.id}`}
                aria-label={`${watch.label}の入荷チェック間隔`}
                className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-xs font-bold disabled:opacity-50"
                value={watch.enabled ? watch.intervalMinutes : 0}
                disabled={productArchived}
                onChange={(e) => onChangeInterval(watch, Number(e.target.value))}
              >
                {INTERVAL_WITH_DISABLED.map((o) => <option key={o.minutes} value={o.minutes}>{o.label}</option>)}
              </select>
            </div>
            <h3 className="text-base font-black leading-snug">{watch.productName} <span className="text-sm font-bold text-[var(--dim)]">／ {watch.label}</span></h3>
            <a href={watch.url} target="_blank" rel="noreferrer" className="text-xs underline decoration-dotted underline-offset-2 break-all line-clamp-1">{watch.url} ↗</a>
            <p className="text-[11px] text-[var(--dim)] mt-1.5">
              最終チェック：{fmtDate(watch.lastCheckedAt)} ・ 次回：{watch.enabled && !productArchived ? fmtDate(watch.nextCheckAt) : "—"}
              {watch.lastChangedAt && <> ・ 監視エリアの最終変化：{fmtDate(watch.lastChangedAt)}</>}
            </p>
            {productArchived && (
              <p className="text-[11px] text-[var(--dim)] mt-1">この商品はアーカイブ中のため、入荷チェックは自動・手動とも行いません。再開するには価格比較タブで商品をアクティブに戻してください。</p>
            )}
          </div>
          {watch.screenshotUrl ? (
            <button onClick={() => onViewScreenshot(watch.screenshotUrl!, `${watch.productName}（${watch.label}）${fmtDate(watch.lastCheckedAt)}時点`)} className="shrink-0 text-left" aria-label={`${watch.label}の直近スクリーンショットを拡大`}>
              <img src={watch.screenshotUrl} alt={`${watch.label}の直近チェック時のスクリーンショット`} className="w-24 h-24 sm:w-32 sm:h-32 object-cover object-top rounded-lg border border-[var(--border)]" loading="lazy" />
              <span className="block text-[10px] font-bold text-[var(--dim)] mt-1 text-center">直近の画面 ↗</span>
            </button>
          ) : (
            <div className="shrink-0 w-24 h-24 sm:w-32 sm:h-32 rounded-lg border border-dashed border-[var(--border)] bg-[var(--surface2)] flex items-center justify-center px-2">
              <p className="text-[10px] text-[var(--dim)] text-center leading-relaxed">スクリーンショットはまだありません（次回チェックで取得します）</p>
            </div>
          )}
        </div>

        {watch.lastStatus === "error" && watch.lastError && (
          <p className="text-xs text-[var(--accent)] mt-2 rounded-lg bg-red-50 dark:bg-red-950/30 px-3 py-2">取得エラー：{watch.lastError}（ログインが必要なページやJavaScript描画のページは取得できないことがあります）</p>
        )}

        {/* 自動特定エリア */}
        <div className="mt-3 rounded-lg bg-[var(--surface2)] border border-[var(--border)] px-3 py-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs font-black">監視エリア（自動特定）</p>
            <button
              onClick={() => onToggleAutoFocus(watch)}
              aria-pressed={watch.autoFocus}
              aria-label={`${watch.label}の自動エリア特定を${watch.autoFocus ? "OFF" : "ON"}にする`}
              className={`rounded-full border px-2.5 py-1 text-[11px] font-black ${watch.autoFocus ? "border-[var(--teal)] bg-[var(--teal-soft)] text-[var(--teal)]" : "border-[var(--border)] text-[var(--dim)]"}`}
            >
              {watch.autoFocus ? "自動特定 ON" : "自動特定 OFF（全体監視）"}
            </button>
          </div>
          {watch.focusLabel && <p className="text-[11px] font-bold text-[var(--teal)] mt-1">{watch.focusLabel}</p>}
          {!watch.focusSnippet && (
            <p className="text-[11px] text-[var(--dim)] mt-1">まだチェックされていません。「今すぐチェック」でエリアを特定します。エリアが合わないときは、自動特定をOFFにするか編集からキーワードを調整してください。</p>
          )}
          {(watch.focusSnippet || watch.lastMatchedKeywords) && (
            <>
              <button onClick={() => setShowFocusDetail((s) => !s)} aria-expanded={showFocusDetail} aria-label={`${watch.label}の監視エリアの詳細を${showFocusDetail ? "閉じる" : "見る"}`} className="text-[11px] font-bold underline underline-offset-2 mt-1.5">
                {showFocusDetail ? "監視エリアの詳細を閉じる" : "監視エリアの詳細を見る"}
              </button>
              {showFocusDetail && (
                <div className="mt-1.5">
                  {watch.focusSnippet && <p className="text-[11px] leading-relaxed text-[var(--dim)] line-clamp-6">{watch.focusSnippet}</p>}
                  {watch.lastMatchedKeywords && <p className="text-[11px] mt-1.5">検出キーワード：<span className="font-bold">{watch.lastMatchedKeywords}</span></p>}
                </div>
              )}
            </>
          )}
        </div>

        {/* 直近チェックの差分 */}
        {latest && (
          <div className="mt-3">
            <button onClick={() => setShowLatestDiff((s) => !s)} aria-expanded={showLatestDiff} className="text-xs font-black underline underline-offset-2">
              {showLatestDiff ? "直近チェックの差分を閉じる" : `直近チェックの差分を見る（${fmtDate(latest.checkedAt)}）`}
            </button>
            {showLatestDiff && (
              <div className="mt-2 rounded-lg border border-[var(--border)] px-3 py-2.5 space-y-2">
                <DiffView check={latest} />
                <div className="flex flex-wrap gap-3 items-start">
                  {prev?.screenshotUrl && (
                    <figure>
                      <img src={prev.screenshotUrl} alt="前回チェック時のスクリーンショット" className="w-28 h-28 object-cover object-top rounded-lg border border-[var(--border)]" loading="lazy" />
                      <figcaption className="text-[10px] text-[var(--dim)] mt-1 text-center">前回 {fmtDate(prev.checkedAt)}</figcaption>
                    </figure>
                  )}
                  {latest.screenshotUrl && (
                    <figure>
                      <button onClick={() => onViewScreenshot(latest.screenshotUrl!, `${watch.label} ${fmtDate(latest.checkedAt)}時点`)} aria-label="今回のスクリーンショットを拡大">
                        <img src={latest.screenshotUrl} alt="今回チェック時のスクリーンショット" className="w-28 h-28 object-cover object-top rounded-lg border border-[var(--teal)]/50" loading="lazy" />
                      </button>
                      <figcaption className="text-[10px] text-[var(--dim)] mt-1 text-center">今回 {fmtDate(latest.checkedAt)} ↗</figcaption>
                    </figure>
                  )}
                  {!latest.screenshotUrl && <p className="text-[11px] text-[var(--dim)]">今回のスクリーンショットは取得できませんでした（本文の取得・判定は完了しています）。</p>}
                </div>
                <p className="text-[10px] text-[var(--dim)]">スクリーンショットは外部の撮影サービス経由で取得した参考画像です。表示まで少し遅れる場合があります。判定は取得した本文テキストに基づきます。</p>
              </div>
            )}
          </div>
        )}

        <div className="flex flex-wrap gap-1.5 mt-3">
          <button onClick={() => onCheck(watch.id)} disabled={checking || productArchived} className="rounded-lg bg-[var(--teal)] text-white px-3 py-2 text-xs font-black disabled:opacity-50">{checking ? "チェック中…" : "今すぐチェック"}</button>
          <button onClick={() => onToggleEnabled(watch)} aria-pressed={watch.enabled} disabled={productArchived} className={btnGhost}>{watch.enabled ? "無効にする" : "有効にする"}</button>
          {watch.checks.length > 0 && <button onClick={() => setShowHistory((s) => !s)} aria-expanded={showHistory} className={btnGhost}>{showHistory ? "履歴を閉じる" : `履歴（${watch.checks.length}）`}</button>}
          <button onClick={() => onEdit(watch)} className="rounded-lg px-3 py-2 text-xs font-bold underline underline-offset-2">編集</button>
          <button onClick={() => onDelete(watch)} aria-label={`${watch.label}の入荷監視を削除`} className="rounded-lg px-3 py-2 text-xs font-bold text-[var(--accent)]">削除</button>
        </div>

        {showHistory && watch.checks.length > 0 && (
          <ul className="mt-3 space-y-2 border-t border-[var(--border)] pt-3">
            {watch.checks.map((c) => {
              const ci = watchStatusInfo(c.status);
              return (
                <li key={c.id} className="rounded-lg bg-[var(--surface2)] px-3 py-2.5">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                    <span className="font-bold">{fmtDate(c.checkedAt)}</span>
                    <span>{ci.dot} {ci.label}</span>
                    {c.matchedKeywords && <span className="text-[var(--dim)]">{c.matchedKeywords}</span>}
                    {c.error && <span className="text-[var(--accent)]">{c.error}</span>}
                    {c.screenshotUrl && <button onClick={() => onViewScreenshot(c.screenshotUrl!, `${watch.label} ${fmtDate(c.checkedAt)}時点`)} className="underline font-bold">画面を見る</button>}
                  </div>
                  {(c.diffAdded.length > 0 || c.diffRemoved.length > 0) && (
                    <p className="text-[11px] mt-1">
                      {c.diffAdded.length > 0 && <span className="text-emerald-700 dark:text-emerald-300 font-bold">＋{c.diffAdded.slice(0, 5).join("、")} </span>}
                      {c.diffRemoved.length > 0 && <span className="text-red-700 dark:text-red-300 font-bold">−{c.diffRemoved.slice(0, 5).join("、")}</span>}
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </article>
  );
}

/* ---------------- Main App ---------------- */
type TabKey = "prices" | "stock" | "alerts";
export function App() {
  const qc = useQueryClient();
  const [tab, setTab] = useState<TabKey>("prices");
  const [notice, setNotice] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [catFilter, setCatFilter] = useState("すべて");
  // 既定はアクティブだけ表示する。アーカイブ（監視終了・保管）は絞り込みで切り替えて見る。
  const [statusFilter, setStatusFilter] = useState("active");
  const [sort, setSort] = useState<"updated" | "bestPrice" | "gap" | "name">("updated");
  // 最安の表示：新品・中古のチェック（既定は両方）＋フリマ由来を含めるかの切替。
  // 混ぜた最安は出さず、最安の数字は定額出品だけから計算する。
  const [bestSel, setBestSel] = useState<BestSelection>(DEFAULT_BEST_SEL);
  // 新品・中古のチェックを切り替える。最後の1つは外せない。
  function toggleBestCondition(c: "new" | "used") {
    setBestSel((prev) => {
      if (prev.conditions.has(c) && prev.conditions.size <= 1) return prev;
      const next = new Set(prev.conditions);
      if (next.has(c)) next.delete(c); else next.add(c);
      return { ...prev, conditions: next };
    });
  }
  // フリマ由来を含めるかの切替は自由にON/OFFできる
  function toggleIncludeMarketplace() {
    setBestSel((prev) => ({ ...prev, includeMarketplace: !prev.includeMarketplace }));
  }
  const [findingCondFilter, setFindingCondFilter] = useState<Record<number, ConditionFilterKey>>({});
  const [offerCondFilter, setOfferCondFilter] = useState<Record<number, ConditionFilterKey>>({});
  const [compareIds, setCompareIds] = useState<Set<number>>(new Set());
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const [showOffers, setShowOffers] = useState<Set<number>>(new Set());
  const [showPriceHistory, setShowPriceHistory] = useState<Set<number>>(new Set());
  const [showProductInfo, setShowProductInfo] = useState<Set<number>>(new Set());
  const [showFindings, setShowFindings] = useState<Set<number>>(new Set());
  const [showAllFindings, setShowAllFindings] = useState<Set<number>>(new Set());
  const [showActions, setShowActions] = useState<Set<number>>(new Set());
  const [showCompare, setShowCompare] = useState(false);

  const [productForm, setProductForm] = useState<{ open: boolean; initial: Product | null }>({ open: false, initial: null });
  const [offerForm, setOfferForm] = useState<{ open: boolean; product: Product | null; initial: Offer | null; prefill: OfferPrefill | null }>({ open: false, product: null, initial: null, prefill: null });
  const [pageWatchForm, setPageWatchForm] = useState<{ open: boolean; initial: PageWatch | null; presetProductId: number | null; presetLabel?: string; presetUrl?: string }>({ open: false, initial: null, presetProductId: null });
  const [formError, setFormError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<Product | null>(null);
  const [confirmDeleteWatch, setConfirmDeleteWatch] = useState<PageWatch | null>(null);
  const [screenshotView, setScreenshotView] = useState<{ url: string; label: string } | null>(null);
  const [showGuide, setShowGuide] = useState(false);

  const data = useQuery({ queryKey: ["products"], queryFn: () => api.listProducts({}) });
  // サーバーから渡された保存タイムゾーンを、時刻表示・入力変換の基準に設定する
  setSavedTimeZone(data.data?.userTimezone);
  const products: Product[] = data.data?.products ?? [];
  const notifications: Notification[] = data.data?.notifications ?? [];
  const pageWatches: PageWatch[] = data.data?.pageWatches ?? [];
  const unreadNotifications: number = data.data?.unreadNotifications ?? 0;

  const invalidate = () => qc.invalidateQueries({ queryKey: ["products"] });
  const onErr = (e: unknown) => setNotice(e instanceof Error ? e.message : "保存に失敗しました。もう一度お試しください。");

  const createProduct = useMutation({
    mutationFn: async (v: Parameters<typeof api.createProduct>[0]) => await api.createProduct(v),
    onSuccess: (r) => { invalidate(); setProductForm({ open: false, initial: null }); setFormError(null);
      const filled: string[] = [];
      if (r.autoFilled.janCode) filled.push(`JAN ${r.autoFilled.janCode}`);
      if (r.autoFilled.modelNumbers) filled.push(`型番 ${r.autoFilled.modelNumbers}`);
      if (r.autoFilled.manufacturerCodes) filled.push(`メーカー型番 ${r.autoFilled.manufacturerCodes}`);
      setNotice(filled.length ? `商品を登録しました。商品コードを自動取得しました：${filled.join("／")}。内容は商品カードで確認でき、違っていれば編集で直せます。` : "商品を登録しました。");
    },
    onError: (e) => setFormError(e instanceof Error ? e.message : "登録に失敗しました"),
  });
  const autoFillIdentifiers = useMutation({
    mutationFn: async (productId: number) => await api.autoFillProductIdentifiers({ productId }),
    onSuccess: (r) => { invalidate();
      const filled: string[] = [];
      if (r.filled.janCode) filled.push(`JAN ${r.filled.janCode}`);
      if (r.filled.modelNumbers) filled.push(`型番 ${r.filled.modelNumbers}`);
      if (r.filled.manufacturerCodes) filled.push(`メーカー型番 ${r.filled.manufacturerCodes}`);
      setNotice(filled.length ? `商品コードを自動取得しました：${filled.join("／")}` : "新しいコードは見つかりませんでした。すでに登録済みのコードはそのまま使います。");
    },
    onError: onErr,
  });
  const updateProduct = useMutation({
    mutationFn: async (v: Parameters<typeof api.updateProduct>[0]) => await api.updateProduct(v),
    onSuccess: () => { invalidate(); setProductForm({ open: false, initial: null }); setFormError(null); },
    onError: (e) => setFormError(e instanceof Error ? e.message : "更新に失敗しました"),
  });
  const deleteProduct = useMutation({
    mutationFn: async (id: number) => await api.deleteProduct({ id }),
    onSuccess: () => { invalidate(); setConfirmDelete(null); },
    onError: onErr,
  });
  const addOffer = useMutation({
    mutationFn: async (v: Parameters<typeof api.addOffer>[0]) => await api.addOffer(v),
    onSuccess: () => { invalidate(); setOfferForm({ open: false, product: null, initial: null, prefill: null }); setFormError(null); },
    onError: (e) => setFormError(e instanceof Error ? e.message : "追加に失敗しました"),
  });
  const updateOffer = useMutation({
    mutationFn: async (v: Parameters<typeof api.updateOffer>[0]) => await api.updateOffer(v),
    onSuccess: () => { invalidate(); setOfferForm({ open: false, product: null, initial: null, prefill: null }); setFormError(null); },
    onError: (e) => setFormError(e instanceof Error ? e.message : "更新に失敗しました"),
  });
  const deleteOffer = useMutation({
    mutationFn: async (id: number) => await api.deleteOffer({ id }),
    onSuccess: invalidate, onError: onErr,
  });
  const searchPrices = useMutation({
    mutationFn: async (productId: number) => await api.searchPrices({ productId }),
    onSuccess: (r) => {
      invalidate();
      const parts: string[] = [];
      if (r.found > 0) parts.push(`Web調査で候補 ${r.found} 件（新品 ${r.newFound} 件／中古 ${r.usedFound} 件、うちフリマ出品 ${r.marketplaceFound} 件・入札 ${r.bidFound} 件。フリマ出品は新品と判断できるものだけ新品にし、それ以外は中古に入れています）`);
      if (r.kakakuImported > 0) parts.push(`価格.comから ${r.kakakuImported} 店舗の価格情報を取り込みました`);
      // 候補リストは自動では開かない（商品が複数あると画面が候補だらけになるため）。件数だけ知らせ、開くのはユーザーの操作に任せる
      setNotice(parts.length ? `${parts.join("、")}。候補は「調査候補」ボタンから開けます。${r.notified ? "通知条件（目標価格以下／値下がり）に当たったため、通知タブにも追加しました。" : ""}` : "候補が見つかりませんでした。商品名を変えて再度お試しください。");
    },
    onError: onErr,
  });
  const importKakaku = useMutation({
    mutationFn: async (productId: number) => await api.importKakakuPrices({ productId }),
    onSuccess: (r) => {
      invalidate();
      if (r.imported > 0) setNotice(`価格.comから ${r.imported} 店舗の価格情報（店舗名・価格・送料・在庫/発送目安・店舗ページへのリンク）を取り込みました。取込分は再取込時に最新の掲載内容で置き換わります。`);
      else if (!r.found) setNotice("価格.comでこの商品の掲載ページは見つかりませんでした。商品の編集で価格.comの商品ページURLを直接入力すると取り込めます。");
      else setNotice(r.error ?? "価格.comのページは見つかりましたが、店舗ごとの価格情報を読み取れませんでした。");
    },
    onError: onErr,
  });
  const dailyRefresh = useMutation({
    mutationFn: async () => await api.dailyRefresh({ force: true }),
    onSuccess: (r) => { invalidate(); setNotice(`再調査が完了しました（価格 ${r.checked} 件／入荷 ${r.pageWatchesChecked} 件${r.notifications > 0 ? `／通知 ${r.notifications} 件` : ""}）。`); },
    onError: onErr,
  });
  const createPageWatch = useMutation({
    mutationFn: async (v: Parameters<typeof api.createPageWatch>[0]) => await api.createPageWatch(v),
    onSuccess: () => { invalidate(); setPageWatchForm({ open: false, initial: null, presetProductId: null }); setFormError(null); setNotice("入荷監視を追加しました。「今すぐチェック」で初回の基準と監視エリアを取得してください。"); setTab("stock"); },
    onError: (e) => setFormError(e instanceof Error ? e.message : "追加に失敗しました"),
  });
  const updatePageWatch = useMutation({
    mutationFn: async (v: Parameters<typeof api.updatePageWatch>[0]) => await api.updatePageWatch(v),
    onSuccess: () => { invalidate(); setPageWatchForm({ open: false, initial: null, presetProductId: null }); setFormError(null); },
    onError: (e) => setFormError(e instanceof Error ? e.message : "更新に失敗しました"),
  });
  const deletePageWatch = useMutation({
    mutationFn: async (id: number) => await api.deletePageWatch({ id }),
    onSuccess: () => { invalidate(); setConfirmDeleteWatch(null); },
    onError: onErr,
  });
  const checkPageWatch = useMutation({
    mutationFn: async (id: number) => await api.checkPageWatch({ id }),
    onSuccess: (r) => {
      invalidate();
      const info = watchStatusInfo(r.status);
      setNotice(r.status === "error" ? "ページの取得に失敗しました。URLや店舗側の制限を確認してください。" : `チェック完了：${info.label}${r.changed ? "（監視エリアに変化あり）" : ""}${r.notified ? "／通知を作成しました" : ""}`);
    },
    onError: onErr,
  });
  const checkAllPageWatches = useMutation({
    mutationFn: async () => await api.checkAllPageWatches({}),
    onSuccess: (r) => { invalidate(); setNotice(`入荷監視を ${r.checked} 件チェックしました${r.notified > 0 ? `（通知 ${r.notified} 件）` : ""}。`); },
    onError: onErr,
  });
  const updateWatchSettings = useMutation({
    mutationFn: async (v: Parameters<typeof api.updateProduct>[0]) => await api.updateProduct(v),
    onSuccess: () => { invalidate(); setNotice("価格調査の設定を保存しました。"); },
    onError: onErr,
  });
  const updatePageWatchQuick = useMutation({
    mutationFn: async (v: Parameters<typeof api.updatePageWatch>[0]) => await api.updatePageWatch(v),
    onSuccess: invalidate, onError: onErr,
  });
  const markNotificationRead = useMutation({
    mutationFn: async (id: number) => await api.markNotificationRead({ id }),
    onSuccess: invalidate, onError: onErr,
  });
  const markAllNotificationsRead = useMutation({
    mutationFn: async () => await api.markAllNotificationsRead({}),
    onSuccess: invalidate, onError: onErr,
  });
  const deleteNotification = useMutation({
    mutationFn: async (id: number) => await api.deleteNotification({ id }),
    onSuccess: invalidate, onError: onErr,
  });
  const deleteFinding = useMutation({
    mutationFn: async (id: number) => await api.deleteFinding({ id }),
    onSuccess: invalidate, onError: onErr,
  });
  const toggleWatch = useMutation({
    mutationFn: async (v: { id: number; watch: boolean }) => await api.updateProduct(v),
    onSuccess: invalidate, onError: onErr,
  });
  const toggleNotify = useMutation({
    mutationFn: async (v: { id: number; notifyEnabled: boolean }) => await api.updateProduct(v),
    onSuccess: invalidate, onError: onErr,
  });
  const toggleStatus = useMutation({
    mutationFn: async (v: { id: number; status: "active" | "archived" }) => await api.updateProduct(v),
    onSuccess: (_r, v) => { invalidate(); setNotice(v.status === "archived" ? "アーカイブしました。監視を終えた商品として保管され、価格調査・入荷チェックは自動・手動とも行いません。「全ステータス」または「アーカイブ」の絞り込みで見られます。" : "アクティブに戻しました。"); },
    onError: onErr,
  });

  const categoriesInUse = useMemo(() => ["すべて", ...Array.from(new Set(products.map((p) => p.category)))], [products]);
  const filtered = useMemo(() => {
    let list = products.filter((p) => {
      if (catFilter !== "すべて" && p.category !== catFilter) return false;
      if (statusFilter !== "すべて" && normalizeStatus(p.status) !== statusFilter) return false;
      if (query.trim()) {
        const q = query.trim().toLowerCase();
        if (!`${p.name} ${p.brand ?? ""} ${p.category} ${p.memo ?? ""} ${p.janCode ?? ""} ${p.modelNumbers ?? ""} ${p.manufacturerCodes ?? ""}`.toLowerCase().includes(q)) return false;
      }
      return true;
    });
    list = [...list].sort((a, b) => {
      if (sort === "bestPrice") return (primaryBestPrice(a, bestSel) ?? Infinity) - (primaryBestPrice(b, bestSel) ?? Infinity);
      if (sort === "name") return a.name.localeCompare(b.name, "ja");
      if (sort === "gap") {
        const pa = primaryBestPrice(a, bestSel);
        const pb = primaryBestPrice(b, bestSel);
        const ga = a.targetPrice != null && pa != null ? pa - a.targetPrice : Infinity;
        const gb = b.targetPrice != null && pb != null ? pb - b.targetPrice : Infinity;
        return ga - gb;
      }
      return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
    });
    return list;
  }, [products, catFilter, statusFilter, query, sort, bestSel]);

  const achieved = products.filter((p) => normalizeStatus(p.status) !== "archived" && achievedConditions(p, bestSel).length > 0);
  const watching = products.filter((p) => p.watch && normalizeStatus(p.status) !== "archived");
  const archivedCount = products.filter((p) => normalizeStatus(p.status) === "archived").length;
  const activeCount = products.length - archivedCount;
  // アーカイブ済み商品の入荷監視はチェック対象外なので、件数・入荷表示からも除く
  const activePageWatches = pageWatches.filter((w) => normalizeStatus(w.productStatus) !== "archived");
  const inStockWatches = activePageWatches.filter((w) => w.lastStatus === "in_stock");
  const compareProducts = products.filter((p) => compareIds.has(p.id));

  function toggleSet(setter: React.Dispatch<React.SetStateAction<Set<number>>>, id: number) {
    setter((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  }
  function handleProductSave(v: ProductFormValues) {
    setFormError(null);
    const status = normalizeStatus(v.status);
    if (productForm.initial) {
      updateProduct.mutate({
        id: productForm.initial.id, name: v.name, category: v.category, brand: v.brand || null, janCode: v.janCode || null, modelNumbers: v.modelNumbers || null, manufacturerCodes: v.manufacturerCodes || null, targetPrice: v.targetPrice, memo: v.memo || null, imageUrl: v.imageUrl || null, status, watch: v.watch, watchIntervalMinutes: v.watchIntervalMinutes, notifyEnabled: v.notifyEnabled, notifyOnTarget: v.notifyOnTarget, notifyOnPriceDrop: v.notifyOnPriceDrop, notifyDropAmount: v.notifyDropAmount, notifyDropPercent: v.notifyDropPercent,
        searchNew: v.searchNew, searchUsed: v.searchUsed, searchMarketplace: v.searchMarketplace, kakakuUrl: v.kakakuUrl || null,
        stockWatchId: v.stockWatchId, stockUrl: v.stockUrl || null, stockLabel: v.stockLabel || null, stockIntervalMinutes: v.stockIntervalMinutes,
      });
    } else {
      createProduct.mutate({
        name: v.name, category: v.category, brand: v.brand || undefined, janCode: v.janCode || null, modelNumbers: v.modelNumbers || null, manufacturerCodes: v.manufacturerCodes || null, autoLookupIdentifiers: true, targetPrice: v.targetPrice, memo: v.memo || undefined, imageUrl: v.imageUrl || undefined, status, watch: v.watch, watchIntervalMinutes: v.watchIntervalMinutes, notifyEnabled: v.notifyEnabled, notifyOnTarget: v.notifyOnTarget, notifyOnPriceDrop: v.notifyOnPriceDrop, notifyDropAmount: v.notifyDropAmount, notifyDropPercent: v.notifyDropPercent,
        searchNew: v.searchNew, searchUsed: v.searchUsed, searchMarketplace: v.searchMarketplace, kakakuUrl: v.kakakuUrl || null,
        stockUrl: v.stockUrl || undefined, stockLabel: v.stockLabel || undefined, stockIntervalMinutes: v.stockIntervalMinutes,
      });
    }
  }
  function handleOfferSave(v: { store: string; price: number; shipping: number; points: number; coupon: number; url: string; note: string; inStock: boolean; condition: PriceConditionKey; isMarketplace: boolean; isBid: boolean; endsAt: string | null }) {
    setFormError(null);
    if (!offerForm.product) return;
    if (offerForm.initial) {
      updateOffer.mutate({ id: offerForm.initial.id, store: v.store, price: v.price, shipping: v.shipping, points: v.points, coupon: v.coupon, url: v.url || null, note: v.note || null, inStock: v.inStock, condition: v.condition, isMarketplace: v.isMarketplace, isBid: v.isBid, endsAt: v.endsAt });
    } else {
      addOffer.mutate({ productId: offerForm.product.id, store: v.store, price: v.price, shipping: v.shipping, points: v.points, coupon: v.coupon, url: v.url || undefined, note: v.note || undefined, inStock: v.inStock, condition: v.condition, isMarketplace: v.isMarketplace, isBid: v.isBid, endsAt: v.endsAt });
    }
  }
  function findingToOffer(p: Product, f: Finding) {
    setFormError(null);
    setOfferForm({ open: true, product: p, initial: null, prefill: { store: f.store ?? f.source ?? "", price: f.price != null ? String(f.price) : "", url: f.url ?? "", note: f.pointsNote ? `調査候補：${f.pointsNote}` : "Web調査候補から追加（価格・条件を確認してください）", condition: f.condition === "used" ? "used" : "new", isMarketplace: isMarketplaceOrigin(f), isBid: f.isBid === true, endsAt: f.endsAt ?? null } });
  }
  function handlePageWatchSave(v: PageWatchFormValues) {
    setFormError(null);
    if (pageWatchForm.initial) {
      updatePageWatch.mutate({ id: pageWatchForm.initial.id, productId: v.productId, label: v.label, url: v.url, includeKeywords: v.includeKeywords || null, excludeKeywords: v.excludeKeywords || null, enabled: v.enabled, intervalMinutes: v.intervalMinutes, notifyEnabled: v.notifyEnabled, notifyOnInStock: v.notifyOnInStock, notifyOnAnyChange: v.notifyOnAnyChange, autoFocus: v.autoFocus });
    } else {
      createPageWatch.mutate({ productId: v.productId, label: v.label, url: v.url, includeKeywords: v.includeKeywords || undefined, excludeKeywords: v.excludeKeywords || undefined, enabled: v.enabled, intervalMinutes: v.intervalMinutes, notifyEnabled: v.notifyEnabled, notifyOnInStock: v.notifyOnInStock, notifyOnAnyChange: v.notifyOnAnyChange, autoFocus: v.autoFocus });
    }
  }
  function offerToPageWatch(p: Product, o: Offer) {
    setFormError(null);
    if (!o.url) { setPageWatchForm({ open: true, initial: null, presetProductId: p.id }); return; }
    setPageWatchForm({ open: true, initial: null, presetProductId: p.id, presetLabel: o.store, presetUrl: o.url });
  }

  const tabs: { key: TabKey; label: string; badge?: number }[] = [
    { key: "prices", label: "価格比較" },
    { key: "stock", label: "入荷監視", badge: inStockWatches.length || undefined },
    { key: "alerts", label: "通知", badge: unreadNotifications || undefined },
  ];

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <main className="mx-auto max-w-5xl px-3 sm:px-5 pb-16 pt-4">
        {/* Compact header */}
        <header className="flex flex-wrap items-center gap-x-4 gap-y-2 mb-3">
          <p className="text-sm text-[var(--dim)]">
            商品 <span className="num font-black text-[var(--text)]">{products.length}</span> 件（アクティブ <span className="num font-black text-[var(--text)]">{activeCount}</span>／アーカイブ <span className="num font-black text-[var(--text)]">{archivedCount}</span>）
            <span className="mx-1.5">・</span>価格調査 <span className="num font-black text-[var(--text)]">{watching.length}</span> 件
            <span className="mx-1.5">・</span>入荷監視 <span className="num font-black text-[var(--text)]">{activePageWatches.filter((w) => w.enabled).length}</span> 件
            {achieved.length > 0 && <><span className="mx-1.5">・</span><span className="font-black text-[var(--teal)]">目標達成 {achieved.length} 件</span></>}
            {inStockWatches.length > 0 && <><span className="mx-1.5">・</span><span className="font-black text-emerald-600 dark:text-emerald-300">入荷の可能性 {inStockWatches.length} 件</span></>}
          </p>
          <span className="flex-1" />
          <button onClick={() => setShowGuide(true)} className={btnGhost}>使い方</button>
          <button onClick={() => dailyRefresh.mutate()} disabled={dailyRefresh.isPending || products.length === 0} className={btnGhost}>
            {dailyRefresh.isPending ? "再調査中…" : "すべて今すぐ再調査"}
          </button>
          <button onClick={() => { setFormError(null); setProductForm({ open: true, initial: null }); }} className="rounded-lg bg-[var(--accent)] text-white px-4 py-2 text-xs font-black">＋ 商品を追加</button>
        </header>

        {/* Tabs */}
        <nav aria-label="表示切り替え" className="flex rounded-xl bg-[var(--surface)] border border-[var(--border)] p-1 mb-4 sticky top-2 z-30 shadow-sm">
          {tabs.map((t) => (
            <button
              key={t.key}
              onClick={() => setTab(t.key)}
              aria-pressed={tab === t.key}
              className={`flex-1 rounded-lg px-3 py-2.5 text-sm font-black transition-colors ${tab === t.key ? "bg-[var(--text)] text-[var(--bg)]" : "text-[var(--dim)]"}`}
            >
              {t.label}
              {t.badge != null && <span className={`ml-1.5 inline-block rounded-full text-[11px] font-black px-2 py-0.5 align-middle ${tab === t.key ? "bg-[var(--accent)] text-white" : "bg-[var(--accent)] text-white"}`}>{t.badge}</span>}
            </button>
          ))}
        </nav>

        {notice && (
          <div className="mb-4 rounded-xl bg-[var(--surface)] border border-[var(--border)] px-4 py-3 flex items-start justify-between gap-3" role="status">
            <p className="text-sm">{notice}</p>
            <button onClick={() => setNotice(null)} aria-label="お知らせを閉じる" className="px-2 text-lg leading-none">×</button>
          </div>
        )}

        {tab === "prices" && (
          <>
            {/* Filters */}
            <section aria-label="検索と絞り込み" className="flex flex-col gap-2 mb-4">
              <div className="flex flex-col sm:flex-row gap-2">
              <input aria-label="商品を検索" className="flex-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm" placeholder="商品名・メーカー・メモで検索" value={query} onChange={(e) => setQuery(e.target.value)} />
              <div className="flex gap-2 min-w-0">
                <select aria-label="カテゴリで絞り込み" className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-2 text-sm flex-1 min-w-0 sm:flex-none" value={catFilter} onChange={(e) => setCatFilter(e.target.value)}>
                  {categoriesInUse.map((c) => <option key={c} value={c}>{c === "すべて" ? "全カテゴリ" : c}</option>)}
                </select>
                <select aria-label="ステータスで絞り込み" className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-2 text-sm flex-1 min-w-0 sm:flex-none" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
                  <option value="すべて">全ステータス</option>
                  {Object.entries(STATUS_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </select>
                <select aria-label="並び替え" className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-2 text-sm flex-1 min-w-0 sm:flex-none" value={sort} onChange={(e) => setSort(e.target.value as typeof sort)}>
                  <option value="updated">更新順</option>
                  <option value="bestPrice">{bestSel.conditions.size === 1 ? `${conditionLabel([...bestSel.conditions][0] ?? "new")}最安順` : "最安順（選択区分・新品優先）"}</option>
                  <option value="gap">目標に近い順</option>
                  <option value="name">名前順</option>
                </select>
              </div>
              </div>
              <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="最安価格の表示設定">
                <span className="text-[11px] font-bold text-[var(--dim)] mr-1">最安の表示：</span>
                {([["new", "新品"], ["used", "中古"]] as const).map(([k, label]) => {
                  const checked = bestSel.conditions.has(k);
                  // 新品・中古の最後の1つは外せない
                  const isLast = checked && bestSel.conditions.size <= 1;
                  return (
                    <button
                      key={k}
                      onClick={() => toggleBestCondition(k)}
                      aria-pressed={checked}
                      aria-disabled={isLast}
                      title={isLast ? "新品・中古のどちらかは選択してください" : undefined}
                      className={`rounded-full border px-3 py-1.5 text-[11px] font-black inline-flex items-center gap-1.5 ${checked ? "border-[var(--text)] bg-[var(--text)] text-[var(--bg)]" : "border-[var(--border)] bg-[var(--surface)] text-[var(--dim)]"} ${isLast ? "opacity-70 cursor-not-allowed" : ""}`}
                    >
                      <span aria-hidden="true" className={`inline-flex items-center justify-center w-3.5 h-3.5 rounded-[4px] border text-[9px] leading-none ${checked ? "bg-[var(--bg)] text-[var(--text)] border-transparent" : "border-current"}`}>{checked ? "✓" : ""}</span>
                      {label}
                    </button>
                  );
                })}
                <button
                  onClick={() => toggleIncludeMarketplace()}
                  aria-pressed={bestSel.includeMarketplace}
                  title="フリマ由来の出品を新品・中古の表示に含めるかの切替です。OFFにすると店舗価格リストと最安から除きます"
                  className={`rounded-full border px-3 py-1.5 text-[11px] font-black inline-flex items-center gap-1.5 ${bestSel.includeMarketplace ? "border-[var(--text)] bg-[var(--text)] text-[var(--bg)]" : "border-[var(--border)] bg-[var(--surface)] text-[var(--dim)]"}`}
                >
                  <span aria-hidden="true" className={`inline-flex items-center justify-center w-3.5 h-3.5 rounded-[4px] border text-[9px] leading-none ${bestSel.includeMarketplace ? "bg-[var(--bg)] text-[var(--text)] border-transparent" : "border-current"}`}>{bestSel.includeMarketplace ? "✓" : ""}</span>
                  フリマを含める
                </button>
                <span className="text-[11px] text-[var(--dim)]">最安は新品・中古を混ぜずに分けて表示します。最安の数字は定額出品だけから計算し、入札価格は最安ボックスの詳細に表示します。「フリマを含める」をOFFにすると、フリマ由来の出品は店舗価格と最安から消えます</span>
              </div>
            </section>

            {achieved.length > 0 && (
              <p className="mb-4 text-sm font-bold text-[var(--teal)]" role="status">目標価格に到達：{achieved.map((p) => `${p.name}（${achievedConditions(p, bestSel).map((b) => b.label).join("・")}）`).join("、")}（購入前に店舗ページで在庫と条件を確認してください）</p>
            )}

            {products.length >= 2 && (
              <section aria-label="商品同士の比較" className="mb-4">
                <button onClick={() => setShowCompare((s) => !s)} aria-expanded={showCompare} className="text-sm font-black underline underline-offset-2">
                  {showCompare ? "商品同士の比較を閉じる" : `商品同士を比べる${compareProducts.length >= 2 ? `（${compareProducts.length}件選択中）` : ""}`}
                </button>
                {showCompare && (
                  <div className="mt-2 rounded-xl bg-[var(--surface)] border border-[var(--border)] p-3 space-y-2">
                    {(compareProducts.length >= 2 ? compareProducts : products).map((p) => {
                      return (
                        <div key={p.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 border-b border-[var(--border)]/60 last:border-0 pb-2 last:pb-0">
                          <span className="font-bold text-sm flex-1 min-w-[140px]">{p.name}</span>
                          {visibleBests(p, bestSel).map((b) => {
                            const bGap = p.targetPrice != null && b.price != null ? b.price - p.targetPrice : null;
                            return (
                              <span key={b.condition} className="text-xs">
                                <span className={`rounded text-[10px] font-black px-1.5 py-0.5 mr-1 ${conditionBadgeCls(b.condition)}`}>{b.label}最安</span>
                                <span className="num font-black text-[var(--accent)]">{yen(b.price)}</span>
                                {b.priceIsBid ? <span className="font-bold text-rose-700 dark:text-rose-300">（入札・定額なし）</span> : null}
                                {b.store ? <span className="text-[var(--dim)]">（{b.store}）</span> : null}
                                {bGap != null && (bGap <= 0
                                  ? <span className="font-bold text-[var(--teal)]"> 目標を{yen(Math.abs(bGap))}下回る</span>
                                  : <span className="font-bold"> 目標まであと{yen(bGap)}</span>)}
                              </span>
                            );
                          })}
                          <span className="text-xs">目標 {yen(p.targetPrice)}</span>
                        </div>
                      );
                    })}
                    <p className="text-[11px] text-[var(--dim)]">各商品カードの「比較に入れる」で対象を選べます（未選択の場合は全商品）。</p>
                  </div>
                )}
              </section>
            )}

            {data.isPending && <p className="text-center py-12 text-[var(--dim)]">読み込み中…</p>}
            {data.error && <p className="text-center py-12 text-[var(--accent)]">読み込みに失敗しました。再読み込みしてください。</p>}
            {!data.isPending && products.length === 0 && (
              <section className="rounded-xl bg-[var(--surface)] border border-dashed border-[var(--border)] px-5 py-12 text-center">
                <h2 className="text-lg font-black mb-2">まだ商品が登録されていません</h2>
                <p className="text-sm text-[var(--dim)] max-w-md mx-auto mb-5">商品を登録すると、店舗ごとの価格を実質価格（本体＋送料−クーポン−ポイント）で比べられます。価格の自動再調査と、商品ページの入荷監視も使えます。</p>
                <button onClick={() => setProductForm({ open: true, initial: null })} className="rounded-lg bg-[var(--accent)] text-white px-5 py-2.5 text-sm font-black">＋ 最初の商品を追加</button>
              </section>
            )}
            {!data.isPending && products.length > 0 && filtered.length === 0 && (
              <p className="text-center py-10 text-[var(--dim)] text-sm">条件に合う商品がありません。検索や絞り込みを変えてください。{statusFilter === "active" && archivedCount > 0 ? `アーカイブ済みが ${archivedCount} 件あります（ステータス絞り込みで「アーカイブ」または「全ステータス」を選ぶと見られます）。` : ""}{statusFilter === "archived" ? "アーカイブ済みの商品はまだありません。" : ""}</p>
            )}

            <div className="space-y-4">
              {filtered.map((p) => {
                const isArchived = normalizeStatus(p.status) === "archived";
                const achievedConds = isArchived ? [] : achievedConditions(p, bestSel);
                const isAchieved = achievedConds.length > 0;
                const isExpanded = expanded.has(p.id);
                const isOffersVisible = showOffers.has(p.id);
                const isHistoryVisible = showPriceHistory.has(p.id);
                const isActionsVisible = showActions.has(p.id);
                const hasChartData =
                  p.history.filter((h) => h.bestNewEffectivePrice != null).length >= 2 ||
                  p.history.filter((h) => h.bestUsedEffectivePrice != null).length >= 2 ||
                  p.history.filter((h) => h.bestEffectivePrice != null).length >= 2;
                const oFilter = offerCondFilter[p.id] ?? "all";
                // 「フリマを含める」がOFFのときは、フリマ由来の出品を
                // 店舗価格リストから消す（最安の計算からも除く。最安側は conditionBests が同じ切替を見る）
                const includeMp = bestSel.includeMarketplace;
                const displayOffers = includeMp ? p.offers : p.offers.filter((o) => !isMarketplaceOrigin(o));
                const hiddenMpCount = p.offers.length - displayOffers.length;
                const condOffers = oFilter === "all" ? displayOffers : displayOffers.filter((o) => o.condition === oFilter);
                // 店舗価格リストは既定では非表示（最安ブロックで価格は確認できるため）。
                // 開いた場合も既定は先頭3件だけ＋「もっと見る」（商品が複数あると一覧が長くなりすぎるため）
                const visibleOffers = isExpanded ? condOffers : condOffers.slice(0, 3);
                const fFilter = findingCondFilter[p.id] ?? "all";
                const condFindings = fFilter === "all" ? p.findings : p.findings.filter((f) => f.condition === fFilter);
                // 調査候補リストも既定で先頭5件だけ＋「もっと見る」
                const visibleFindings = showAllFindings.has(p.id) ? condFindings : condFindings.slice(0, 5);
                const newFindingCount = p.findings.filter((f) => f.condition === "new").length;
                const usedFindingCount = p.findings.filter((f) => f.condition === "used").length;
                const bidFindingCount = p.findings.filter((f) => f.isBid).length;
                const myWatches = pageWatches.filter((w) => w.productId === p.id);
                // 区分ごとの最安オファー（在庫ありを優先し、表示中の店舗価格の中から選ぶ）。
                // 「最安」バッジと2位との差は、定額出品の中でだけ比べる（入札価格は数字に含めない）
                const fixedDisplayOffers = displayOffers.filter((o) => !o.isBid);
                const bestOfferIdByCondition: Record<string, number | null> = {
                  new: (fixedDisplayOffers.find((o) => o.condition === "new" && o.inStock) ?? fixedDisplayOffers.find((o) => o.condition === "new"))?.id ?? null,
                  used: (fixedDisplayOffers.find((o) => o.condition === "used" && o.inStock) ?? fixedDisplayOffers.find((o) => o.condition === "used"))?.id ?? null,
                };
                // 区分ごとの入札の最安オファー（定額が無い区分でだけ数字として出す・詳細表示用）
                const bidDisplayOffers = displayOffers.filter((o) => o.isBid);
                const bestBidIdByCondition: Record<string, number | null> = {
                  new: (bidDisplayOffers.find((o) => o.condition === "new" && o.inStock) ?? bidDisplayOffers.find((o) => o.condition === "new"))?.id ?? null,
                  used: (bidDisplayOffers.find((o) => o.condition === "used" && o.inStock) ?? bidDisplayOffers.find((o) => o.condition === "used"))?.id ?? null,
                };
                return (
                  <article key={p.id} className={`rounded-xl bg-[var(--surface)] border overflow-hidden ${isArchived ? "border-dashed border-[var(--border)] opacity-80" : "border-[var(--border)]"}`}>
                    <div className="p-4 pb-3">
                      <div className="flex gap-3">
                        {p.imageUrl ? (
                          <img src={p.imageUrl} alt="" className="w-14 h-14 rounded-lg object-cover border border-[var(--border)] shrink-0" onError={(e) => { (e.target as HTMLImageElement).style.display = "none"; }} />
                        ) : null}
                        <div className="min-w-0 flex-1">
                          <h3 className="text-lg font-black leading-snug">{p.brand ? <span className="text-[var(--dim)] font-bold text-sm mr-1">{p.brand}</span> : null}{p.name}</h3>
                          <div className="flex items-center gap-2.5 mt-1 text-[11px] text-[var(--dim)] whitespace-nowrap overflow-hidden">
                            <span className={`rounded px-1.5 py-0.5 font-black shrink-0 ${isArchived ? "bg-[var(--surface2)] border border-[var(--border)] text-[var(--dim)]" : "bg-[var(--teal-soft)] text-[var(--teal)]"}`}>{statusLabel(p.status)}</span>
                            <span className="inline-flex items-center gap-1 shrink-0" title={p.watch ? `価格調査 ${intervalLabel(p.watchIntervalMinutes)}` : "価格調査 無効"}>
                              <ClockIcon />
                              <span className="font-bold">{p.watch ? shortIntervalLabel(p.watchIntervalMinutes) : "調査OFF"}</span>
                            </span>
                            {p.watch && (
                              <button
                                onClick={() => toggleNotify.mutate({ id: p.id, notifyEnabled: !p.notifyEnabled })}
                                disabled={toggleNotify.isPending}
                                aria-pressed={p.notifyEnabled}
                                aria-label={`${p.name}の通知を${p.notifyEnabled ? "OFF" : "ON"}にする`}
                                title={p.notifyEnabled ? "通知ON（タップでOFF）" : "通知OFF（タップでON）"}
                                className={`inline-flex items-center justify-center shrink-0 min-h-0 h-6 w-6 rounded-full ${p.notifyEnabled ? "text-[var(--teal)]" : "text-[var(--dim)] opacity-70"} disabled:opacity-40`}
                              >
                                <BellIcon off={!p.notifyEnabled} />
                              </button>
                            )}
                            <span className="inline-flex items-center gap-1 shrink-0" title={myWatches.length === 0 ? "入荷チェック未設定" : `入荷チェック ${myWatches.map((w) => w.enabled ? intervalLabel(w.intervalMinutes) : "無効").join("／")}`}>
                              <BoxIcon />
                              <span className="font-bold">入荷 {myWatches.length === 0 ? "未設定" : (() => { const en = myWatches.find((w) => w.enabled); return en ? shortIntervalLabel(en.intervalMinutes) : "OFF"; })()}{myWatches.length > 1 ? ` 他${myWatches.length - 1}` : ""}</span>
                            </span>
                            {isAchieved && <span className="font-black text-[var(--teal)] shrink-0">目標達成</span>}
                            {myWatches.some((w) => w.lastStatus === "in_stock") && <span className="font-black text-emerald-600 dark:text-emerald-300 shrink-0">入荷の可能性あり</span>}
                          </div>
                          {p.memo && <p className="text-xs text-[var(--dim)] mt-1 line-clamp-2">{p.memo}</p>}
                        </div>
                      </div>
                      <div className="mt-3">
                        {(() => {
                          const bests = visibleBests(p, bestSel);
                          const priced = bests.filter((b) => b.price != null);
                          const empty = bests.filter((b) => b.price == null);
                          const shortLabel = (c: PriceConditionKey) => c === "new" ? "新品" : "中古";
                          const emptyOff = empty.filter((b) => !(b.condition === "new" ? p.searchNew : p.searchUsed));
                          return (
                            <>
                              {priced.length > 0 && (
                                <div className="flex flex-wrap gap-2.5">
                                  {priced.map((b) => {
                                    const bGap = p.targetPrice != null && b.price != null ? b.price - p.targetPrice : null;
                                    const bAchieved = bGap != null && bGap <= 0;
                                    // 最安オファーに商品ページURLが保存されていれば、見出し＋価格を
                                    // タップでそのページを新しいタブで開くリンクにする。URLが無い
                                    // オファーはリンクにせず、タップしても何もしない。
                                    const boxUrl = b.offer?.url ?? null;
                                    const bidUrl = !b.priceIsBid && b.bidOffer ? (b.bidOffer.url ?? null) : null;
                                    const headBlock = (
                                      <>
                                        <p className="text-[11px] font-bold text-[var(--dim)] flex items-center gap-1.5">
                                          <span className={`rounded text-[10px] font-black px-1.5 py-0.5 ${conditionBadgeCls(b.condition)}`}>{b.label}</span>
                                          {b.priceIsBid ? "最安 入札価格（定額出品なし）" : "最安 実質価格"}{b.store ? `（${b.store}）` : ""}{boxUrl ? <span aria-hidden="true" className="font-black text-[var(--accent)]">↗</span> : null}
                                        </p>
                                        <p className={`num text-3xl leading-none font-bold text-[var(--accent)] mt-1.5 ${boxUrl ? "underline decoration-2 underline-offset-4" : ""}`}>{yen(b.price)}</p>
                                      </>
                                    );
                                    const bidLine = !b.priceIsBid && b.bidOffer ? (
                                      <>
                                        入札の最安：<span className="num font-black text-[var(--text)]">{yen(b.bidOffer.effectivePrice)}</span>（{originBadgeLabel(b.bidOffer)}{b.bidOffer.endsAt ? `・終了：${fmtDate(b.bidOffer.endsAt)}` : ""}）※最安の数字には含めていません{bidUrl ? <span aria-hidden="true" className="font-black text-[var(--accent)]"> ↗</span> : null}
                                      </>
                                    ) : null;
                                    return (
                                      <div key={b.condition} className={`rounded-lg border px-3 py-2.5 min-w-[168px] flex-1 sm:flex-none ${b.condition === "used" ? "border-amber-300/70 dark:border-amber-800/60 bg-amber-50/60 dark:bg-amber-950/20" : "border-[var(--border)] bg-[var(--surface2)]"}`}>
                                        {boxUrl ? (
                                          <a href={boxUrl} target="_blank" rel="noreferrer" aria-label={`${p.name}の${b.label}最安${b.store ? `（${b.store}）` : ""}の商品ページを開く`} className="block rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]">
                                            {headBlock}
                                          </a>
                                        ) : headBlock}
                                        {b.offer && isMarketplaceOrigin(b.offer) && (
                                          <p className="mt-1.5"><span className="rounded bg-sky-100 text-sky-800 dark:bg-sky-900/40 dark:text-sky-200 text-[10px] font-black px-1.5 py-0.5">{originBadgeLabel(b.offer)}</span></p>
                                        )}
                                        {b.priceIsBid && b.offer && (
                                          <p className="text-[11px] font-bold mt-1.5 text-rose-700 dark:text-rose-300">
                                            {b.offer.endsAt ? `終了：${fmtDate(b.offer.endsAt)} ・ ` : ""}入札価格は終了まで変動します
                                          </p>
                                        )}
                                        {bidLine && (bidUrl ? (
                                          <a href={bidUrl} target="_blank" rel="noreferrer" aria-label={`${p.name}の入札の最安の出品ページを開く`} className="block text-[11px] mt-1.5 text-[var(--dim)] underline decoration-dotted underline-offset-2 rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]">
                                            {bidLine}
                                          </a>
                                        ) : (
                                          <p className="text-[11px] mt-1.5 text-[var(--dim)]">{bidLine}</p>
                                        ))}
                                        {p.targetPrice != null && (
                                          <p className="text-[11px] font-bold mt-1.5">
                                            目標 <span className="num">{yen(p.targetPrice)}</span>
                                            {!b.priceIsBid && bGap != null && (bAchieved
                                              ? <span className="text-[var(--teal)] font-black ml-1.5">{yen(Math.abs(bGap))} 下回っています</span>
                                              : <span className="ml-1.5 text-[var(--dim)]">あと <span className="num font-black text-[var(--text)]">{yen(bGap)}</span></span>)}
                                          </p>
                                        )}
                                      </div>
                                    );
                                  })}
                                </div>
                              )}
                              {empty.length > 0 && (
                                <p className={`text-[11px] text-[var(--dim)] ${priced.length > 0 ? "mt-2" : ""}`}>
                                  {empty.map((b) => shortLabel(b.condition)).join("・")}：店舗価格はまだありません{emptyOff.length > 0 ? `（${emptyOff.map((b) => shortLabel(b.condition)).join("・")}は調査対象OFF）` : ""}{priced.length === 0 && p.targetPrice != null ? ` ・ 目標 ${yen(p.targetPrice)}` : ""}
                                </p>
                              )}
                            </>
                          );
                        })()}
                        <p className="text-[11px] text-[var(--dim)] mt-2">最終調査：{fmtDate(p.lastCheckedAt)}</p>
                      </div>
                      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1">
                        <button onClick={() => toggleSet(setShowProductInfo, p.id)} aria-expanded={showProductInfo.has(p.id)} aria-label={`${p.name}の商品情報を${showProductInfo.has(p.id) ? "閉じる" : "見る"}`} className="text-xs font-bold underline underline-offset-2 text-[var(--dim)]">
                          {showProductInfo.has(p.id) ? "商品情報を閉じる" : "商品情報を見る"}
                        </button>
                        {hasChartData && (
                          <button onClick={() => toggleSet(setShowPriceHistory, p.id)} aria-expanded={isHistoryVisible} aria-label={`${p.name}の価格推移を${isHistoryVisible ? "閉じる" : "見る"}`} className="text-xs font-bold underline underline-offset-2 text-[var(--dim)]">
                            {isHistoryVisible ? "価格推移を閉じる" : "価格推移を見る"}
                          </button>
                        )}
                      </div>
                      {showProductInfo.has(p.id) && (
                        <div className="mt-2 rounded-lg bg-[var(--surface2)] border border-[var(--border)] px-3 py-2.5 space-y-2">
                          <p className="text-[11px] text-[var(--dim)]">
                            カテゴリ：<span className="font-bold text-[var(--text)]">{p.category}</span>
                            {isArchived && <span className="ml-2">アーカイブ（監視終了・保管中／価格・入荷チェックはしません）</span>}
                          </p>
                          {(p.janCode || p.modelNumbers || p.manufacturerCodes) ? (
                            <p className="flex flex-wrap gap-1">
                              {p.janCode && <span className="inline-block rounded bg-[var(--surface)] border border-[var(--border)] px-1.5 py-0.5 text-[11px] font-bold num">JAN {p.janCode}</span>}
                              {p.modelNumbers && <span className="inline-block rounded bg-[var(--surface)] border border-[var(--border)] px-1.5 py-0.5 text-[11px] font-bold">型番 {p.modelNumbers}</span>}
                              {p.manufacturerCodes && <span className="inline-block rounded bg-[var(--surface)] border border-[var(--border)] px-1.5 py-0.5 text-[11px] font-bold">メーカー型番 {p.manufacturerCodes}</span>}
                            </p>
                          ) : (
                            <p>
                              <button onClick={() => autoFillIdentifiers.mutate(p.id)} disabled={autoFillIdentifiers.isPending} className="text-[11px] font-bold underline underline-offset-2 disabled:opacity-50">{autoFillIdentifiers.isPending ? "商品コードを自動取得中…" : "JAN・型番を自動取得する（検索が正確になります）"}</button>
                            </p>
                          )}
                          {p.kakakuUrl && (
                            <p className="text-[11px]">
                              <a href={p.kakakuUrl} target="_blank" rel="noreferrer" className="underline decoration-dotted underline-offset-2 font-bold">価格.com掲載あり ↗</a>
                            </p>
                          )}
                        </div>
                      )}
                      {isHistoryVisible && hasChartData && <HistoryChart history={p.history} sel={bestSel} />}
                    </div>

                    {/* 店舗価格（オファー一覧）は既定では非表示。
                        最安は上の最安ブロックで確認できるため、詳細な店舗一覧は
                        見たいときだけ開く。開いた場合も既定は先頭3件だけ表示する。 */}
                    {p.offers.length > 0 && !isOffersVisible && (
                      <div className="border-t border-[var(--border)] px-4 py-2.5 flex flex-wrap items-center gap-2">
                        <span className="text-xs text-[var(--dim)]">
                          店舗価格 <span className="num font-black text-[var(--text)]">{displayOffers.length}</span> 件
                          <span className="ml-1.5">（新品 {displayOffers.filter((o) => o.condition === "new").length}／中古 {displayOffers.filter((o) => o.condition === "used").length}）</span>
                          {(() => { const mpCount = displayOffers.filter((o) => isMarketplaceOrigin(o)).length; return mpCount > 0 ? <span>、フリマ出品 {mpCount} 件</span> : null; })()}
                          {hiddenMpCount > 0 && <span className="ml-1.5 font-bold">フリマ出品 {hiddenMpCount} 件は非表示中（「最安の表示」で含められます）</span>}
                        </span>
                        <span className="flex-1" />
                        <button onClick={() => toggleSet(setShowOffers, p.id)} aria-expanded={false} aria-label={`${p.name}の店舗価格一覧を見る`} className="text-xs font-black underline underline-offset-2">店舗価格を見る</button>
                      </div>
                    )}
                    {p.offers.length > 0 && isOffersVisible && (
                      <div className="border-t border-[var(--border)] px-4 py-2 flex flex-wrap items-center gap-1.5" role="group" aria-label={`${p.name}の店舗価格の新品・中古フィルタ`}>
                        <span className="text-[11px] font-bold text-[var(--dim)] mr-1">店舗価格：</span>
                        {([["all", `すべて（${displayOffers.length}）`], ["new", `新品（${displayOffers.filter((o) => o.condition === "new").length}）`], ["used", `中古（${displayOffers.filter((o) => o.condition === "used").length}）`]] as const).map(([k, label]) => (
                          <button key={k} onClick={() => setOfferCondFilter((s) => ({ ...s, [p.id]: k }))} aria-pressed={oFilter === k} className={`rounded-full border px-2.5 py-1 text-[11px] font-black ${oFilter === k ? "border-[var(--text)] bg-[var(--text)] text-[var(--bg)]" : "border-[var(--border)] text-[var(--dim)]"}`}>{label}</button>
                        ))}
                        <span className="flex-1" />
                        <button onClick={() => toggleSet(setShowOffers, p.id)} aria-expanded={true} aria-label={`${p.name}の店舗価格一覧を閉じる`} className="text-[11px] font-bold text-[var(--dim)] px-1.5 py-1 underline underline-offset-2">閉じる</button>
                      </div>
                    )}
                    {p.offers.length > 0 && isOffersVisible ? (
                      condOffers.length === 0 ? (
                        <p className="px-4 py-3 text-sm text-[var(--dim)]">{oFilter === "all" && hiddenMpCount > 0 ? `フリマ出品の店舗価格 ${hiddenMpCount} 件は、「最安の表示」で「フリマを含める」がOFFのため非表示です。ONにすると表示されます。` : `${oFilter === "all" ? "" : conditionLabel(oFilter)}の店舗価格はまだありません。`}</p>
                      ) : (
                      <ul className="divide-y divide-[var(--border)]/60">
                        {visibleOffers.map((o) => {
                          const isBest = o.inStock && bestOfferIdByCondition[o.condition] === o.id;
                          // 定額が無い区分では、入札の最安が数字として表示されるため、その行にも印を付ける
                          const isBidBest = o.isBid && o.inStock && bestOfferIdByCondition[o.condition] == null && bestBidIdByCondition[o.condition] === o.id;
                          // 同じ区分の定額の中での2位（新品と中古、入札を混ぜて比べない）
                          const secondInCondition = isBest
                            ? fixedDisplayOffers.filter((x) => x.condition === o.condition && x.inStock && x.id !== o.id).sort((a, b) => a.effectivePrice - b.effectivePrice)[0]
                            : undefined;
                          return (
                            <li key={o.id} className={`px-4 py-2.5 ${isBest || isBidBest ? "bg-[var(--accent-soft)]/50" : ""} ${!o.inStock ? "opacity-50" : ""}`}>
                              <div className="flex items-baseline gap-2">
                                {isBest && <span className="rounded bg-[var(--accent)] text-white text-[10px] font-black px-1.5 py-0.5 shrink-0">{`${conditionLabel(o.condition)}最安`}</span>}
                                {isBidBest && <span className="rounded bg-rose-600 text-white text-[10px] font-black px-1.5 py-0.5 shrink-0">入札の最安</span>}
                                <span className={`rounded text-[10px] font-black px-1.5 py-0.5 shrink-0 ${conditionBadgeCls(o.condition)}`}>{conditionLabel(o.condition)}</span>
                                {isMarketplaceOrigin(o) && <span className="rounded bg-sky-100 text-sky-800 dark:bg-sky-900/40 dark:text-sky-200 text-[10px] font-black px-1.5 py-0.5 shrink-0">{originBadgeLabel(o)}</span>}
                                {o.source === "kakaku" && <span className="rounded bg-[var(--surface2)] border border-[var(--border)] text-[10px] font-black px-1.5 py-0.5 shrink-0">価格.com取込</span>}
                                <span className="font-bold text-sm min-w-0">
                                  {o.url ? <a href={o.url} target="_blank" rel="noreferrer" className="underline decoration-dotted underline-offset-2">{o.store} ↗</a> : o.store}
                                  {!o.inStock && <span className="ml-1 text-[11px] text-[var(--accent)] font-black">在庫なし</span>}
                                </span>
                                <span className="flex-1" />
                                <span className={`num font-black ${isBest ? "text-[var(--accent)] text-lg" : ""}`}>{yen(o.effectivePrice)}</span>
                              </div>
                              <p className="text-[11px] text-[var(--dim)] mt-0.5">
                                本体 {yen(o.price)} ・ 送料 {o.shipping ? yen(o.shipping) : "無料"}{o.coupon ? ` ・ クーポン −${yen(o.coupon)}` : ""}{o.points ? ` ・ ポイント −${yen(o.points)}` : ""} ・ {fmtDate(o.checkedAt)}確認
                                {o.isBid && <span className="font-bold text-rose-700 dark:text-rose-300"> ・ 入札{o.endsAt ? ` ・ 終了：${fmtDate(o.endsAt)}` : ""} ・ 現在の入札価格（終了まで変動）</span>}
                                {!o.isBid && isMarketplaceOrigin(o) && <span className="font-bold"> ・ 定額</span>}
                                {isBest && secondInCondition && (secondInCondition.effectivePrice > o.effectivePrice
                                  ? <span className="text-[var(--teal)] font-bold"> ・ 同じ区分の2位より {yen(secondInCondition.effectivePrice - o.effectivePrice)} 安い</span>
                                  : <span className="text-[var(--teal)] font-bold"> ・ 同じ区分の2位と同額</span>)}
                              </p>
                              {o.note && <p className="text-[11px] text-[var(--dim)]">{o.note}</p>}
                              <p className="mt-0.5">
                                <button aria-label={`${o.store}の価格を編集`} onClick={() => { setFormError(null); setOfferForm({ open: true, product: p, initial: o, prefill: null }); }} className="text-[11px] font-bold underline underline-offset-2 mr-3">編集</button>
                                <button aria-label={`${o.store}の価格を削除`} onClick={() => deleteOffer.mutate(o.id)} className="text-[11px] font-bold text-[var(--accent)]">削除</button>
                              </p>
                            </li>
                          );
                        })}
                      </ul>
                      )
                    ) : p.offers.length === 0 ? (
                      <p className="border-t border-[var(--border)] px-4 py-3 text-sm text-[var(--dim)]">店舗価格がまだありません。「価格を調べる」でWeb候補を集めるか、「店舗価格を追加」で手入力してください。</p>
                    ) : null}
                    {isOffersVisible && condOffers.length > 3 && (
                      <button onClick={() => toggleSet(setExpanded, p.id)} aria-expanded={isExpanded} className="w-full py-2 text-xs font-bold text-[var(--dim)] border-t border-[var(--border)]">
                        {isExpanded ? "店舗価格をたたむ（先頭3件だけ表示）" : `店舗価格をもっと見る（残り ${condOffers.length - 3} 店舗）`}
                      </button>
                    )}

                    {showFindings.has(p.id) && (
                      <div className="border-t border-[var(--border)] bg-[var(--surface2)] px-4 py-3">
                        <div className="flex items-center justify-between mb-2">
                          <h4 className="text-sm font-black">Web調査の候補（{p.findings.length}件）</h4>
                          <button onClick={() => toggleSet(setShowFindings, p.id)} className="text-xs font-bold text-[var(--dim)] px-2">閉じる</button>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 mb-2" role="group" aria-label={`${p.name}の調査結果の新品・中古フィルタ`}>
                          {([["all", `すべて（${p.findings.length}）`], ["new", `新品（${newFindingCount}）`], ["used", `中古（${usedFindingCount}）`]] as const).map(([k, label]) => (
                            <button key={k} onClick={() => setFindingCondFilter((s) => ({ ...s, [p.id]: k }))} aria-pressed={fFilter === k} className={`rounded-full border px-2.5 py-1 text-[11px] font-black ${fFilter === k ? "border-[var(--text)] bg-[var(--text)] text-[var(--bg)]" : "border-[var(--border)] text-[var(--dim)]"}`}>{label}</button>
                          ))}
                          <span className="text-[11px] text-[var(--dim)] ml-1">調査対象：{p.searchNew ? "新品ON" : "新品OFF"}／{p.searchUsed ? "中古ON" : "中古OFF"}／{p.searchMarketplace ? "フリマON（定額＋入札）" : "フリマOFF"}</span>
                        </div>
                        {p.findings.length === 0 && <p className="text-sm text-[var(--dim)]">候補はまだありません。</p>}
                        {p.findings.length > 0 && condFindings.length === 0 && <p className="text-sm text-[var(--dim)]">{fFilter === "all" ? "" : conditionLabel(fFilter)}の候補はまだありません。{fFilter === "used" && !p.searchUsed ? "中古の調査はOFFです。操作メニュー内の「価格調査の設定」からONにできます。" : ""}</p>}
                        <ul className="space-y-2">
                          {visibleFindings.map((f) => (
                            <li key={f.id} className="rounded-lg bg-[var(--surface)] border border-[var(--border)] p-3">
                              <div className="flex items-start justify-between gap-2">
                                <div className="min-w-0">
                                  <p className="mb-1 flex flex-wrap gap-1">
                                    <span className={`rounded text-[10px] font-black px-1.5 py-0.5 ${f.condition === "unknown" ? "bg-[var(--surface2)] border border-[var(--border)] text-[var(--dim)]" : conditionBadgeCls(f.condition)}`}>{conditionLabel(f.condition)}</span>
                                    {isMarketplaceOrigin(f) && <span className="rounded bg-sky-100 text-sky-800 dark:bg-sky-900/40 dark:text-sky-200 text-[10px] font-black px-1.5 py-0.5">{originBadgeLabel(f)}</span>}
                                  </p>
                                  {f.url ? <a href={f.url} target="_blank" rel="noreferrer" className="text-sm font-bold underline decoration-dotted underline-offset-2 line-clamp-2">{f.title} ↗</a> : <p className="text-sm font-bold line-clamp-2">{f.title}</p>}
                                  <p className="text-[11px] text-[var(--dim)] mt-0.5">{f.source ?? ""} ・ {fmtDate(f.foundAt)} 取得</p>
                                  {f.isBid && (
                                    <p className="text-[11px] font-bold text-rose-700 dark:text-rose-300 mt-0.5">
                                      入札 ・ 現在の入札価格（終了まで変動します）{f.endsAt ? ` ・ 終了：${fmtDate(f.endsAt)}` : ""}
                                    </p>
                                  )}
                                </div>
                                {f.price != null && <span className="num font-bold text-[var(--accent)] whitespace-nowrap">{yen(f.price)}</span>}
                              </div>
                              {f.snippet && <p className="text-xs text-[var(--dim)] mt-1 line-clamp-2">{f.snippet}</p>}
                              {f.pointsNote && <p className="text-xs mt-1">{f.pointsNote}</p>}
                              <div className="flex gap-2 mt-2">
                                <button onClick={() => findingToOffer(p, f)} className="rounded-md bg-[var(--text)] text-[var(--bg)] px-3 py-1.5 text-xs font-bold">オファーに追加</button>
                                <button onClick={() => deleteFinding.mutate(f.id)} aria-label={`調査候補「${f.title}」を削除`} className="rounded-md border border-[var(--border)] px-3 py-1.5 text-xs font-bold">候補を削除</button>
                              </div>
                            </li>
                          ))}
                        </ul>
                        {condFindings.length > 5 && (
                          <button onClick={() => toggleSet(setShowAllFindings, p.id)} aria-expanded={showAllFindings.has(p.id)} className="w-full mt-2 py-2 text-xs font-bold text-[var(--dim)] rounded-lg border border-[var(--border)] bg-[var(--surface)]">
                            {showAllFindings.has(p.id) ? "候補をたたむ（先頭5件だけ表示）" : `候補をもっと見る（残り ${condFindings.length - 5} 件）`}
                          </button>
                        )}
                        <p className="text-[11px] text-[var(--dim)] mt-2">候補の価格は検索結果の抜粋から抽出した参考値です。追加前に店舗ページで確認してください。「ヤフオクの検索から判別」とある候補は、ヤフオクとYahoo!フリマを別々に検索したものではなく、ヤフオクの検索ページ1か所の取得結果から、ヤフオク出品とYahoo!フリマ出品を判別して振り分けたものです。</p>
                      </div>
                    )}

                    {/* 操作メニューは既定で折りたたむ。最安の確認が主目的で、
                        価格調査・取込・追加・編集などの操作ボタン群は必要なときだけ開く。
                        店舗価格や価格推移と同じ「まず最安を見て、詳細は開いて見る」方針に揃える。 */}
                    {!isActionsVisible ? (
                      <div className="border-t border-[var(--border)] px-4 py-2.5 flex flex-wrap items-center gap-2">
                        <span className="text-xs text-[var(--dim)]">
                          操作メニュー
                          {p.findings.length > 0 && <span className="ml-1.5">候補 <span className="num font-black text-[var(--text)]">{p.findings.length}</span> 件</span>}
                        </span>
                        <span className="flex-1" />
                        <button onClick={() => toggleSet(setShowActions, p.id)} aria-expanded={false} aria-label={`${p.name}の操作メニューを開く`} className="text-xs font-black underline underline-offset-2">操作を開く</button>
                      </div>
                    ) : (
                      <div className="border-t border-[var(--border)]">
                        <div className="px-4 pt-2.5 pb-1 flex flex-wrap items-center gap-2">
                          <span className="text-xs font-black">操作メニュー</span>
                          <span className="flex-1" />
                          <button onClick={() => toggleSet(setShowActions, p.id)} aria-expanded={true} aria-label={`${p.name}の操作メニューを閉じる`} className="text-[11px] font-bold text-[var(--dim)] px-1.5 py-1 underline underline-offset-2">閉じる</button>
                        </div>
                        <div className="px-3 pb-2.5 pt-1 flex flex-wrap gap-1.5">
                          {isArchived ? (
                            <p className="w-full text-[11px] text-[var(--dim)]">アーカイブ中は価格調査・価格.com取込・入荷監視の追加はできません。チェックを再開するには「アクティブに戻す」を押してください。</p>
                          ) : (
                            <>
                              <button onClick={() => searchPrices.mutate(p.id)} disabled={searchPrices.isPending && searchPrices.variables === p.id} className="rounded-lg bg-[var(--accent)] text-white px-3 py-2 text-xs font-black disabled:opacity-50">
                                {searchPrices.isPending && searchPrices.variables === p.id ? "調査中…" : "価格を調べる"}
                              </button>
                              <button onClick={() => importKakaku.mutate(p.id)} disabled={importKakaku.isPending && importKakaku.variables === p.id} className={btnGhost} title="価格.comに掲載がある場合、掲載店舗ごとの価格情報を取り込みます">
                                {importKakaku.isPending && importKakaku.variables === p.id ? "価格.com取込中…" : "価格.comから価格取込"}
                              </button>
                              <button onClick={() => { setFormError(null); setPageWatchForm({ open: true, initial: null, presetProductId: p.id }); }} className={btnGhost}>＋ 入荷監視</button>
                              {p.offers.filter((o) => o.url).slice(0, 1).map((o) => (
                                <button key={o.id} onClick={() => offerToPageWatch(p, o)} className={btnGhost}>{o.store}のURLで入荷監視</button>
                              ))}
                            </>
                          )}
                          <button onClick={() => { setFormError(null); setOfferForm({ open: true, product: p, initial: null, prefill: null }); }} className={btnGhost}>＋ 店舗価格</button>
                          {p.findings.length > 0 && (
                            <button onClick={() => toggleSet(setShowFindings, p.id)} className={btnGhost}>
                              {showFindings.has(p.id) ? "候補を閉じる" : `調査候補（${p.findings.length}：新品${newFindingCount}／中古${usedFindingCount}、うち入札${bidFindingCount}）`}
                            </button>
                          )}
                          <button onClick={() => toggleSet(setCompareIds, p.id)} aria-pressed={compareIds.has(p.id)} className={`rounded-lg border px-3 py-2 text-xs font-bold ${compareIds.has(p.id) ? "border-[var(--teal)] bg-[var(--teal-soft)] text-[var(--teal)]" : "border-[var(--border)]"}`}>
                            {compareIds.has(p.id) ? "比較中" : "比較に入れる"}
                          </button>
                          <button onClick={() => toggleWatch.mutate({ id: p.id, watch: !p.watch })} aria-pressed={p.watch} className={btnGhost}>
                            {p.watch ? "価格調査を無効にする" : "価格調査を有効にする"}
                          </button>
                          <button onClick={() => toggleStatus.mutate({ id: p.id, status: isArchived ? "active" : "archived" })} disabled={toggleStatus.isPending} aria-label={isArchived ? `${p.name}をアクティブに戻す` : `${p.name}をアーカイブする`} className={btnGhost}>
                            {isArchived ? "アクティブに戻す" : "アーカイブする"}
                          </button>
                          <span className="flex-1" />
                          <button onClick={() => { setFormError(null); setProductForm({ open: true, initial: p }); }} className="rounded-lg px-3 py-2 text-xs font-bold underline underline-offset-2">編集</button>
                          <button onClick={() => setConfirmDelete(p)} className="rounded-lg px-3 py-2 text-xs font-bold text-[var(--accent)]">削除</button>
                        </div>
                        <div className="mx-3 mb-3 rounded-lg bg-[var(--surface2)] border border-[var(--border)] px-3 py-2.5">
                          <p className="text-xs font-black mb-2.5">
                            価格調査の設定
                            <span className="font-bold text-[var(--dim)] ml-2">{p.watch ? intervalLabel(p.watchIntervalMinutes) : "無効"}</span>
                          </p>
                          <NotifySettings key={`${p.id}-${p.watch ? p.watchIntervalMinutes : 0}-${p.notifyDropAmount ?? ""}-${p.notifyDropPercent ?? ""}-${p.searchNew}-${p.searchUsed}-${p.searchMarketplace}`} product={p} onSave={(v) => updateWatchSettings.mutate(v)} saving={updateWatchSettings.isPending} />
                          <p className="text-[11px] text-[var(--dim)] mt-2">入荷チェックの間隔／無効は、この商品の「編集」または「入荷監視」タブの各監視カードで変えられます（価格調査とは別です）。</p>
                        </div>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          </>
        )}

        {tab === "stock" && (
          <>
            <div className="flex flex-wrap items-center gap-2 mb-3">
              <p className="text-sm text-[var(--dim)] flex-1 min-w-[220px]">
                指定した商品ページを定期チェックします。監視エリアはMuseが自動で特定するので、範囲の指定は不要です。各チェックでは差分とスクリーンショットで「ちゃんと見に行けたか」を確認できます。
              </p>
              <button onClick={() => checkAllPageWatches.mutate()} disabled={checkAllPageWatches.isPending || activePageWatches.filter((w) => w.enabled).length === 0} className={btnGhost}>
                {checkAllPageWatches.isPending ? "チェック中…" : "すべて今すぐチェック"}
              </button>
              <button onClick={() => { setFormError(null); setPageWatchForm({ open: true, initial: null, presetProductId: products[0]?.id ?? null }); }} disabled={products.length === 0} className="rounded-lg bg-[var(--teal)] text-white px-4 py-2 text-xs font-black disabled:opacity-50">＋ 入荷監視を追加</button>
            </div>
            {inStockWatches.length > 0 && (
              <p className="mb-3 text-sm font-bold text-emerald-700 dark:text-emerald-300" role="status">入荷の可能性あり：{inStockWatches.map((w) => `${w.productName}（${w.label}）`).join("、")}</p>
            )}
            {products.length === 0 && <p className="text-sm text-[var(--dim)] py-8 text-center">先に「価格比較」タブで商品を登録すると、入荷監視を追加できます。</p>}
            {products.length > 0 && pageWatches.length === 0 && (
              <div className="rounded-xl bg-[var(--surface)] border border-dashed border-[var(--border)] px-4 py-8 text-center">
                <p className="text-sm font-bold mb-1">まだ入荷監視がありません</p>
                <p className="text-xs text-[var(--dim)] max-w-md mx-auto">売り切れ中の商品ページURLを登録しておくと、入荷キーワードが出たタイミングで通知タブに知らせます。商品カードの「＋ 入荷監視」からも作れます。</p>
              </div>
            )}
            <div className="space-y-4">
              {pageWatches.map((w) => (
                <WatchCard
                  key={w.id}
                  watch={w}
                  productArchived={normalizeStatus(w.productStatus) === "archived"}
                  onCheck={(id) => checkPageWatch.mutate(id)}
                  checking={checkPageWatch.isPending && checkPageWatch.variables === w.id}
                  onToggleEnabled={(ww) => updatePageWatchQuick.mutate({ id: ww.id, enabled: !ww.enabled })}
                  onChangeInterval={(ww, selection) => updatePageWatchQuick.mutate(selection === 0 ? { id: ww.id, enabled: false } : { id: ww.id, enabled: true, intervalMinutes: selection })}
                  onToggleAutoFocus={(ww) => updatePageWatchQuick.mutate({ id: ww.id, autoFocus: !ww.autoFocus })}
                  onEdit={(ww) => { setFormError(null); setPageWatchForm({ open: true, initial: ww, presetProductId: null }); }}
                  onDelete={(ww) => setConfirmDeleteWatch(ww)}
                  onViewScreenshot={(url, label) => setScreenshotView({ url, label })}
                />
              ))}
            </div>
            <p className="text-[11px] text-[var(--dim)] mt-6">入荷判定はページ内の文言に基づく目安で、実際の在庫を保証するものではありません。購入前に店舗ページで最終確認してください。</p>
          </>
        )}

        {tab === "alerts" && (
          <>
            <div className="flex items-center justify-between mb-3">
              <p className="text-sm text-[var(--dim)]">価格（目標価格以下／前回からの値下がり）と入荷（在庫なし→入荷の可能性／監視エリアの変化）の通知がここに届きます。</p>
              {unreadNotifications > 0 && (
                <button onClick={() => markAllNotificationsRead.mutate()} className="text-xs font-bold underline underline-offset-2 px-2 shrink-0">すべて既読にする</button>
              )}
            </div>
            {notifications.length === 0 && (
              <div className="rounded-xl bg-[var(--surface)] border border-dashed border-[var(--border)] px-4 py-8 text-center">
                <p className="text-sm font-bold mb-1">まだ通知はありません</p>
                <p className="text-xs text-[var(--dim)] max-w-md mx-auto">商品の価格調査や入荷チェックで条件に当たると、ここに記録されます。値下がり通知の金額／％しきい値は、各商品の操作メニュー内の「価格調査の設定」から変えられます。</p>
              </div>
            )}
            <ul className="space-y-2">
              {notifications.map((n) => {
                const drop = dropInfo(n.previousPrice, n.price);
                return (
                  <li key={n.id} className={`rounded-xl border px-4 py-3 bg-[var(--surface)] ${n.isRead ? "border-[var(--border)] opacity-70" : "border-[var(--teal)]/40"}`}>
                    <div className="flex items-start justify-between gap-2">
                      <p className="text-sm font-bold">{n.title}</p>
                      <span className="text-[11px] text-[var(--dim)] whitespace-nowrap">{fmtDate(n.createdAt)}</span>
                    </div>
                    {drop && (n.type === "price_drop" || n.type === "target_reached") && (
                      <p className="mt-1.5">
                        <span className="inline-block rounded-full bg-[var(--teal-soft)] text-[var(--teal)] text-xs font-black px-2.5 py-1 num">
                          {yen(n.previousPrice)} → {yen(n.price)}（−{yen(drop.amount)}／−{drop.percent}%）
                        </span>
                      </p>
                    )}
                    <p className="text-xs text-[var(--dim)] mt-1 leading-relaxed">{n.message}</p>
                    <div className="flex gap-3 mt-1.5">
                      {!n.isRead && <button onClick={() => markNotificationRead.mutate(n.id)} className="text-xs font-bold underline underline-offset-2">既読にする</button>}
                      {n.pageWatchId != null && <button onClick={() => setTab("stock")} className="text-xs font-bold underline underline-offset-2">入荷監視で差分を見る</button>}
                      <button onClick={() => deleteNotification.mutate(n.id)} aria-label={`通知「${n.title}」を削除`} className="text-xs font-bold text-[var(--accent)]">削除</button>
                    </div>
                  </li>
                );
              })}
            </ul>
            <p className="text-[11px] text-[var(--dim)] mt-4">通知はこのスペース内のみで、チャットやプッシュには届きません。</p>
          </>
        )}

        <p className="text-center text-[11px] text-[var(--dim)] mt-8">価格と在庫は登録・調査・チェック時点のものです。購入前に各店舗ページで最新の価格と在庫を確認してください。</p>
      </main>

      {showGuide && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50 sm:p-4" role="dialog" aria-label="使い方" onClick={() => setShowGuide(false)}>
          <div className="w-full max-w-2xl max-h-[92vh] overflow-y-auto rounded-t-2xl sm:rounded-2xl bg-[var(--surface)] p-5 shadow-xl" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-3">
              <h2 className="text-base font-black">使い方</h2>
              <button onClick={() => setShowGuide(false)} aria-label="使い方を閉じる" className="px-3 text-xl leading-none">×</button>
            </div>
            <div className="space-y-3 text-sm leading-relaxed text-[var(--dim)]">
              <p>実質価格 ＝ 本体価格 ＋ 送料 − クーポン − ポイント還元。最安は新品・中古を混ぜずに分けて表示します。最安ボックスの価格表示（URLが保存されているオファーの場合）と、詳細の「入札の最安」の行はタップすると、その店舗・出品の商品ページを新しいタブで開きます。価格調査の対象は商品ごとに「新品を調べる／中古を調べる／フリマを調べる」でON/OFFでき、調査結果と店舗価格は新品・中古でフィルタできます。</p>
              <p>「最安の表示」は、新品・中古のチェック（既定は両方選択。最後の1つは外せない）と、「フリマを含める」かの切替（自由にON/OFF可）からなります。OFFにすると、フリマ由来の出品は店舗価格リストから消え、最安の計算からも除かれます。</p>
              <p>定額か入札かは区分ではなく、出品ごとの表示です。フリマの出品（ヤフオクの即決価格つき出品・入札のみの出品、Yahoo!フリマ・メルカリ・ラクマ等の定額出品）は、出品の状態情報（ヤフオクの検索データの状態、商品説明・タイトルなど）で新品と判断できる根拠があるものだけを新品とし、状態情報がない／判別できないものはすべて中古として、店舗価格と最安では新品／中古の区分に入れて表示します。「フリマ状態不明」という区分はありません。フリマ由来の出品には「ヤフオク出品（定額）」「ヤフオク出品（入札）」「Yahoo!フリマ出品（定額）」などの出品元バッジが付きます。売り切れ出品は候補に入りません。</p>
              <p>最安の数字は定額出品だけから計算します。入札価格は最安ボックスの詳細に「入札の最安」として表示するだけで、数字には含めません（その区分に定額出品が1件もない場合だけ、入札であることを明記して入札の最安を数字として表示します）。入札価格は入札の状況で変動し、終了時刻を過ぎると落札もできなくなるため、終了日時も一緒に表示しています。表示価格は取得時点の入札価格で、最終的な落札価格とは限りません。価格推移も新品／中古ごとに定額の最安だけを記録し、入札価格は記録しません。</p>
              <p>Yahoo!フリマ／ヤフオク分は、各サイトを別々に検索するのではなく、ヤフオクの検索ページ1か所の取得結果から出品を判別してフリマ／ヤフオクに振り分けて表示しています（候補には「ヤフオクの検索から判別」と表示します）。フリマ出品は売り切れ・終了が早いため、購入前に出品ページで必ず確認してください。</p>
              <p>価格.comに掲載がある商品は、掲載店舗ごとの価格情報（価格・送料・在庫/発送目安・店舗ページへのリンク）を自動で取り込みます（商品の説明文などは取り込みません）。価格調査と入荷チェックはそれぞれ別の間隔で自動チェックされます。</p>
              <p>ステータスはアクティブ（今監視している）とアーカイブ（監視を終えて保管）の2種類で、一覧は既定でアクティブだけを表示します。アーカイブした商品は、価格調査・入荷チェックの自動チェックも手動チェックも行わず、情報はそのまま残ります。アクティブに戻すとチェックを再開します。</p>
              <p>各商品の操作メニュー（価格を調べる・価格.com取込・店舗価格／入荷監視の追加・比較・価格調査の設定・アーカイブ・編集・削除）は既定で折りたたまれており、「操作を開く」から使えます。</p>
            </div>
          </div>
        </div>
      )}

      {screenshotView && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4" role="dialog" aria-label="スクリーンショット拡大表示" onClick={() => setScreenshotView(null)}>
          <div className="w-full max-w-2xl max-h-[92vh] overflow-y-auto rounded-2xl bg-[var(--surface)] p-4 shadow-xl" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-2">
              <h2 className="text-sm font-black">{screenshotView.label}</h2>
              <button onClick={() => setScreenshotView(null)} aria-label="スクリーンショットを閉じる" className="px-3 text-xl leading-none">×</button>
            </div>
            <img src={screenshotView.url} alt={`${screenshotView.label}のスクリーンショット`} className="w-full rounded-lg border border-[var(--border)]" />
            <p className="text-[11px] text-[var(--dim)] mt-2">外部の撮影サービス経由で取得した参考画像です。在庫判定は取得した本文テキストに基づきます。</p>
          </div>
        </div>
      )}
      {pageWatchForm.open && (
        <PageWatchForm
          initial={pageWatchForm.initial}
          presetProductId={pageWatchForm.presetProductId}
          presetLabel={pageWatchForm.presetLabel}
          presetUrl={pageWatchForm.presetUrl}
          products={products}
          onClose={() => setPageWatchForm({ open: false, initial: null, presetProductId: null })}
          onSave={handlePageWatchSave}
          saving={createPageWatch.isPending || updatePageWatch.isPending}
          error={formError}
        />
      )}
      {productForm.open && (
        <ProductForm
          key={productForm.initial?.id ?? "new"}
          initial={productForm.initial}
          primaryWatch={productForm.initial ? (pageWatches.filter((w) => w.productId === productForm.initial!.id)[0] ?? null) : null}
          watchCount={productForm.initial ? pageWatches.filter((w) => w.productId === productForm.initial!.id).length : 0}
          onClose={() => setProductForm({ open: false, initial: null })}
          onSave={handleProductSave}
          saving={createProduct.isPending || updateProduct.isPending}
          error={formError}
        />
      )}
      {offerForm.open && offerForm.product && (
        <OfferForm
          productName={offerForm.product.name}
          initial={offerForm.initial}
          prefill={offerForm.prefill}
          onClose={() => setOfferForm({ open: false, product: null, initial: null, prefill: null })}
          onSave={handleOfferSave}
          saving={addOffer.isPending || updateOffer.isPending}
          error={formError}
        />
      )}
      {confirmDelete && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-label="削除の確認">
          <div className="w-full max-w-sm rounded-2xl bg-[var(--surface)] p-5 shadow-xl">
            <h2 className="text-base font-black mb-2">「{confirmDelete.name}」を削除しますか？</h2>
            <p className="text-sm text-[var(--dim)] mb-4">店舗価格・調査候補・価格履歴・入荷監視もすべて削除されます。この操作は取り消せません。</p>
            <div className="flex gap-2">
              <button onClick={() => setConfirmDelete(null)} className="flex-1 rounded-lg border border-[var(--border)] py-2.5 text-sm font-bold">キャンセル</button>
              <button onClick={() => deleteProduct.mutate(confirmDelete.id)} disabled={deleteProduct.isPending} className="flex-1 rounded-lg bg-[var(--accent)] text-white py-2.5 text-sm font-black disabled:opacity-50">削除する</button>
            </div>
          </div>
        </div>
      )}
      {confirmDeleteWatch && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-label="入荷監視削除の確認">
          <div className="w-full max-w-sm rounded-2xl bg-[var(--surface)] p-5 shadow-xl">
            <h2 className="text-base font-black mb-2">入荷監視「{confirmDeleteWatch.label}」を削除しますか？</h2>
            <p className="text-sm text-[var(--dim)] mb-4">対象：{confirmDeleteWatch.productName}／{confirmDeleteWatch.url}。チェック履歴も削除されます。</p>
            <div className="flex gap-2">
              <button onClick={() => setConfirmDeleteWatch(null)} className="flex-1 rounded-lg border border-[var(--border)] py-2.5 text-sm font-bold">キャンセル</button>
              <button onClick={() => deletePageWatch.mutate(confirmDeleteWatch.id)} disabled={deletePageWatch.isPending} className="flex-1 rounded-lg bg-[var(--accent)] text-white py-2.5 text-sm font-black disabled:opacity-50">削除する</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
