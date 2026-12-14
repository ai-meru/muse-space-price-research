# Data Plan

## Context provenance
- `作りたいスペースのテーマは 価格調査` (prior user statement; theme of the artifact)
- `複数の商品を比べられる汎用的な価格調査スペースで作って` (prior user statement accepted as scope; explicitly generic multi-product comparison, NOT a single-product UGREEN-only dashboard — design therefore centers on a reusable product registry + per-product store comparison + cross-product comparison)
- MEMORY.md notes an existing UGREEN DXP8800 Plus price watch (ヨドバシ 219,800円 etc.) — used only as background that the user cares about points/shipping-aware effective prices; NOT seeded as user records, since the user explicitly chose the generic space. The UGREEN example may appear only if the user adds it themselves.

## Tested sources
### ctx.tool.web_search (via probe-ctx)
**Used by**: `searchPrices` action (per-product web price research) and `dailyRefresh` action (scheduled re-check)
**Test command**: `bun /opt/muse/assets/spaces/ts-runtime/dist/probe-ctx.js < /tmp/probe-search.ts` with `ctx.tool.web_search("UGREEN DXP8800 Plus 価格 最安値")`
**Sample output**: 10 results with title/url/source/snippet; e.g. yodobashi.com product page snippet containing `価格： ￥187,830 （税込）`, `ゴールドポイント： 18,783`, plus UGREEN official store USD/EUR prices. Confirms search returns real store pages with price/points text in snippets.
**Processing**: Server action searches `<product name> 価格` (+ optional store hint), then `ctx.inference.complete` with a JSON schema distills snippets into candidate findings (store, price if explicitly present, points note, url, source). Findings are stored separately from user-confirmed offers; a price is never auto-promoted — the user taps a finding to convert it into an offer, editing the numbers first. If inference finds no explicit price, the finding keeps price=null and shows only title/snippet/link.

## Web-search sources
### Product price research (per product, on demand + daily)
**Delivered by**: `searchPrices` / `dailyRefresh` actions
**Checked with**: probe-ctx web_search above — results carry title, url, source, snippet with real prices

## Watch interval & notifications (added 2026-11-20 per user request)
- **Per-product watch interval**: `products.watch_interval_minutes` ∈ {10, 30, 60, 180, 360, 720, 1440, 4320, 10080} minutes (10分〜1週間, default 1440). Stored in minutes (migration 0004 converted the earlier hours column ×60) so 10-minute and 30-minute intervals — added 2026-11-20 per user follow-up — are representable. Edited in the product form and via a quick select on each watched product card. `nextCheckAt` = last_checked_at + interval is computed server-side and shown on the card.
- **Scheduler**: Cron every 10 minutes (`space_action` → `dailyRefresh` with `force=false`, job id `price-research-frequent-check`, replacing the former daily-only job) only re-searches watched products whose interval has elapsed (`isDue`); not-due products are counted as `skipped`. The manual "今すぐ再調査" button calls `dailyRefresh` with `force=true` and ignores intervals. Every run still snapshots all products' best prices (history stays one row per product per day).
- **Per-product notifications**: `products.notify_enabled` (master ON/OFF, default ON) plus condition toggles `notify_on_target` / `notify_on_price_drop` (default ON). After a watch check, the cheapest new finding is compared: at/below target price → `target_reached` notification; below the current best offer effective price → `price_drop` notification. Rows land in the `notifications` table (kept latest 30) and render in the in-app notification list with read/delete controls — this artifact has no push channel, so notifications are in-space only and the UI copy says so. `products.last_notified_price` dedupes: the same candidate price never notifies twice; changing any notify setting resets it so the next check can notify again.

## 入荷・ページ変化監視 (added 2026-11-20 per user request, changedetection.io-style)
- **Verbatim request**: `単なる価格調査だけではなく、入荷通知機能もつけられないかな？ Changedetection.ioのような機能 価格調査だけでなく指定URLの画面で入荷がわかる変化があれば通知`
- **Model**: New tables `page_watches` (migration 0005) + `page_watch_checks`. Each watch is tied to a product (`product_id` NOT NULL, so notifications reuse the existing `notifications.product_id`), with `label` (store name), `url` (the exact product-page URL the user pastes), customizable `include_keywords` / `exclude_keywords` (comma/newline separated; empty = defaults), `enabled`, `interval_minutes` (same 10分〜1週間 set, default 30), `notify_enabled` / `notify_on_in_stock` (default ON) / `notify_on_any_change` (default OFF).
- **Fetch channel**: Server action fetches the URL directly with global `fetch` (15s timeout, browser-like UA, follows redirects), strips script/style/tags to visible text (capped 200k chars), computes a content hash (`simpleHash`). No external service; no headless browser — pages requiring JavaScript rendering or login will honestly surface as `error` status with the fetch error shown, not a fabricated stock state.
- **判定**: Defaults — in-stock: 在庫あり/カートに入れる/購入する/残りわずか/入荷しました 等; out-of-stock: 在庫なし/売り切れ/品切れ/入荷待ち/販売終了/SOLD OUT 等. If only in-keywords match → `in_stock`; only out-keywords → `out_of_stock`; both → strong buy signal (カートに入れる等) wins for `in_stock`; neither + hash changed → `changed`; neither + no change → keep previous/unknown. Snippet around first matched keyword and matched keyword list are stored and shown.
- **通知**: First check is baseline only (no notification, like changedetection.io). Afterwards: transition into `in_stock` from any other status (when `notify_on_in_stock`) → `in_stock` notification; any hash change (when `notify_on_any_change`) → `page_changed` notification. Deduped by `last_notified_hash` (same page content never notifies twice); changing URL/keywords resets it. Notifications land in the same `notifications` table (new types `in_stock`/`page_changed`, new nullable `page_watch_id` column) and render in the same in-app list — in-space only, UI copy says so.
- **Scheduler integration**: No new cron. The existing 10-minute cron (`dailyRefresh`, `force=false`) now also checks due page watches (`isPageWatchDue`); manual global button (`force=true`), per-watch "今すぐチェック" (`checkPageWatch`), and "すべて今すぐチェック" (`checkAllPageWatches`) ignore intervals. Checks history kept latest 30 per watch, shown expandable.
- **UI**: Dedicated 「入荷・ページ変化監視」 section (status badge, interval, last/next check, matched keywords, snippet, history, edit/delete/toggle), per-product mini-list + 「入荷監視を追加」 button on each product card, and one-tap creation prefilled from an offer's URL. Summary strip counts enabled watches and in-stock candidates; an emerald banner surfaces watches currently `in_stock`.

## 自動エリア特定・差分・スクショ／値下がりしきい値通知／タブUI (added 2026-11-20 per user request)
- **Verbatim request**: `特定部分監視に関してはこちらで指定するのではなくMuseの方で自動的に判断すべき箇所を調整できる？ 差分表示は、直近の入荷チェックがちゃんと行われたかスクショも確認できると良いね` / `単に安くなった、前回よりいくら（金額または%）安くなった場合と、目標価格を下回った時に通知できるようにしたいね` / `UIを見直してごちゃごちゃしないデザインにしてほしい`
- **自動エリア特定 (auto focus)**: `page_watches.auto_focus` (default ON, migration 0006). ユーザーはCSS/XPathを指定しない。サーバーが取得本文から在庫キーワード（購入系は重み4、その他3）と価格表記（重み2）のアンカー密度が最も高い900字ウィンドウを監視エリアとして自動特定し、`focus_snippet` / `focus_label`（例：「自動特定：在庫あり／¥197,820 などの周辺を監視中」）に保存してUIに表示する。変化判定はページ全体ではなくフォーカス範囲の正規化ハッシュ（日付・時刻・残り時間などのノイズを除去）で行い、広告・おすすめ欄の変化に反応しない。合わない場合は監視カード／編集フォームでOFFにして全体監視へ切替可能（切替時は focus_hash をリセットして再基準化）。チェックのたびにエリアは選び直される。
- **差分表示**: `page_watch_checks` に `focus_snippet` / `prev_focus_snippet` / `diff_added` / `diff_removed`（JSON配列）を保存。語句レベルの追加（緑）／消失（赤・打消し）チップと、前回／今回の監視エリア抜粋の並列表示を入荷監視タブで提供。ページ変化通知のメッセージにも差分の語句要約が入る。
- **スクリーンショット**: チェック時に外部撮影サービス thum.io（`https://image.thum.io/get/width/1000/wait/3/<監視URL>`、ビルド時に動作確認：example.com / yodobashi.com でPNG画像が返ることを確認）からページ画像を取得し、`ctx.blobs` に自前コピーして `page_watch_checks.screenshot_key` / `page_watches.last_screenshot_key` に保存。8KB未満（生成中プレースホルダ等）や画像でない応答は採用しない。失敗してもチェック・判定は継続し、UIでは「取得できませんでした」と正直に表示。UIでは直近サムネイル、前回／今回の並列表示、拡大モーダルを提供し、「外部サービス経由の参考画像・判定は本文テキストに基づく」と明記。
- **値下がり通知のしきい値**: `products.notify_drop_amount`（円、100円〜）/ `notify_drop_percent`（%、1〜90）nullable。比較基準は「前回チェック時の候補最安」`products.last_candidate_price`（毎回の調査で更新。初回は最安オファー実質価格にフォールバック）。通知条件：目標価格を下回る（`target_reached`）／前回より値下がり（`price_drop`）。しきい値未設定なら少しでも下がれば通知、設定時は金額・割合のどちらか一方を満たせば通知。通知タイトル・本文・通知タブのチップに「前回 ¥X → 今回 ¥Y（−¥Z／−P%）」を必ず表示（`notifications.price` / `previous_price` を使用）。
- **UI整理**: 単一の長いページから、スティッキーなタブ（価格比較／入荷監視／通知・未読と入荷可能性はバッジ）へ再構成。ヘッダーは件数の1行サマリ＋主要アクションのみ。オファーは横スクロール表をやめてコンパクトな行リストに。商品ごとの監視・通知設定はカード内の折りたたみ（details）に集約し、しきい値もその場で編集・保存できる。入荷監視は専用タブに分離。

## 監視モード：価格調査／入荷チェック／無効を登録時に両方設定 (added 2026-11-20 per user request)
- **Verbatim request**: `入荷チェックのみをしたい場合があるので、入荷チェック、価格調査、無効のような選択肢があると良いです／商品登録時点で入荷チェック、価格調査の2つを設定できるとなおよし／それぞれの監視は間隔指定または監視無効を設定できれば良いと思うけど、その辺はどう思う？／その設計で入れて`
- **設計（合意済み）**: ON/OFFトグルを別に置かず、間隔セレクトの中に「無効（監視しない）」を含める。0分を番兵値とし、DBには保存しない。価格調査は `0 → products.watch=false`、入荷チェックは `0 → page_watches.enabled=false` に変換する。既存スキーマで表現できるためマイグレーションなし。
- **組み合わせ**: 価格だけ／入荷だけ／両方／両方無効の4パターンが1画面で完結する。在庫切れで価格が固定の商品は入荷だけ短い間隔、価格は無効、といった使い方ができる。
- **登録時（createProduct拡張）**: リクエストに `stockUrl` / `stockLabel`（空欄ならURLのドメイン）/ `stockIntervalMinutes`（0=無効、未指定含む）を追加。URLがあれば商品と同時に入荷監視（page_watches）も作成し、間隔が無効なら `enabled=false` でURLを保持する。間隔が有効なのにURLが空ならエラーで止める（画面側でも同じ検証メッセージを表示）。レスポンスは `{id, pageWatchId}`。
- **編集時（updateProduct拡張）**: `stockWatchId` / `stockUrl` / `stockLabel` / `stockIntervalMinutes` を渡した場合のみ代表の入荷監視（最初の1件）を作成・更新する。URLを空にして保存すると代表の監視を削除、間隔を無効にするとURLを残したまま停止。URL変更時は通知済みハッシュ等をリセット。これらのフィールドを渡さない既存の呼び出し（通知設定のクイック保存、価格トグル）は入荷監視に触れない。複数監視がある商品では、フォームに「代表1件のみ編集・残りは入荷監視タブ」と明記する。
- **UI統一**: 商品フォーム（価格調査セクション＋入荷チェックセクションを並置）、商品カードの「価格調査の設定」折りたたみ、入荷監視フォーム、入荷監視カードのクイック間隔セレクト、すべて同じ「間隔＋無効」セレクトを使う。商品カードのメタ行には常に「価格調査：間隔／無効」「入荷チェック：間隔／無効／未設定」を表示し、モードが一目で分かるようにした。スケジューラ（10分cron → dailyRefresh）は従来どおり watch=false / enabled=false をスキップするので、無効はそのまま「チェックしない」になる。

## 入荷判定の誤判定修正：構造化データ最優先＋在庫切れ優先＋弱いキーワード単独では在庫ありにしない (fixed 2026-11-21 per user report)
- **Verbatim report**: `現在入荷チェックしているmac miniだけど画面上に在庫切れと表示されているのに在庫がある可能性と表示されたよ` → `直して`
- **実測した原因（Apple Store Mac mini 整備済製品ページ https://www.apple.com/jp/xc/product/FU9D3J/A を直接取得して確認）**: ページの構造化データは `"availability":"http://schema.org/OutOfStock"`（価格 ¥114,800）で在庫切れが正しい。一方、本文テキスト化では script が除去され構造化データが消えていたうえ、可視テキストに残る唯一の「在庫あり系」キーワードが AppleCare FAQ 内の「AppleCareのプランを購入することはできますか？」に含まれる弱い「購入する」だけで、在庫切れキーワードは本文に1つも無い。従来判定は「購入する」を強い購入キーワードとして in_stock にしていたため誤判定した。自動フォーカスの抜粋にも脚注・FAQが混入していた。
- **修正（runPageWatchCheck / fetchPageText）**:
  1. **構造化データを最優先**: `fetchPageText` がテキスト化前に生HTMLから JSON-LD等の `availability`（schema.org）を抽出（`extractStructuredAvailability`）。OutOfStock/SoldOut/Discontinued が1つでもあれば在庫なし、InStock系のみなら在庫あり。判定根拠は検出キーワード欄に「構造化データ:…→在庫なし／あり」として保存・表示する。実ページで OutOfStock → out_of_stock になることを検証済み。
  2. **在庫切れを優先**: 監視エリア（フォーカス範囲）内に在庫切れキーワードがあれば、在庫ありキーワードがあっても out_of_stock。
  3. **弱いキーワード単独では在庫ありにしない**: 既定キーワードの「購入する」「販売中」は弱い扱い（ユーザーがカスタム指定した場合は除く）。強いキーワード（在庫あり／カートに入れる／今すぐ購入 等）が監視エリア内にある場合だけ in_stock とする。弱い一致のみの場合はその旨を検出キーワード欄に注記し、前回の in_stock も引き継がない。
  4. **ボイラープレート除去とフォーカス重み**: テキスト化前に header/footer/nav/aside を除去。自動フォーカスでも「購入する」の重みを 4→1 に下げ、在庫切れキーワードを 4 に上げ、脚注・FAQ側に監視エリアが引っ張られないようにした。
- **既存の誤った状態の是正**: 修正後の再チェックで Mac mini 監視の `last_status` は out_of_stock に更新される（post-submit で `checkAllPageWatches` を1回実行し、10分cronでも継続チェックされる）。スキーマ変更なし（既存カラムに根拠を保存）。

## 型番の区切りはカンマだけ（スラッシュは型番の一部） (fixed 2026-11-21 per user instruction)
- **Verbatim instruction**: `製品型番の区切りはカンマだけにする。スラッシュは区切り文字として扱わないこと。Mac mini（商品ID 2）の型番は現在「MU9D3J, A」と保存・表示されているが、正しくは1つの型番「MU9D3J/A」なので、この登録済みデータも「MU9D3J/A」に直すこと`
- **原因**: 共通関数 `splitCodes` がスラッシュ／改行でも分割していたため、自動取得した「MU9D3J/A」が保存時に「MU9D3J, A」に壊れていた。ラベル付き表記からの決定的抽出の正規表現もスラッシュを含まず「MU9D3J」までしか拾えなかった。
- **修正**: `splitCodes` の区切りはカンマ（半角,・全角，・読点、）だけに統一（入力・自動取得の統合・保存の正規化・価格検索のクエリ生成すべてこの関数経由）。ラベル抽出の正規表現はスラッシュを含むコードを丸ごと拾う。商品名からの型番トークン抽出も `/A` 等の接尾辞を切らない。フォームの案内文も「カンマで区切る／スラッシュは型番の一部」に変更。表示は従来どおり型番文字列を1チップで出すため、保存値が直れば「型番 MU9D3J/A」と1つに表示される。
- **登録済みデータの是正**: 商品ID 2（Mac mini）の `model_numbers` を post-submit で `updateProduct {id:2, modelNumbers:"MU9D3J/A"}` により正確値へ更新する（ユーザーが提示した正確な型番そのもの。推測値は混ぜない）。UGREEN（商品ID 1）のカンマ区切りコードは変更なし。

## 新品／中古の調査＋価格.com価格情報の自動取込 (added 2026-11-21 per user request)
- **Verbatim request**: `価格調査に新品と中古品の2種類を調査できるようにしてほしい／対象はONOFFできるように。調査結果のリストから新品、中古のフィルタ機能もほしい／価格調査で価格ドットコムに掲載商品であればそれぞれの店舗の商品情報を自動で取り込んで` → 訂正：`価格.comからの自動取り込みは「商品情報」ではなく「価格情報」です。価格.comに掲載されている商品であれば、掲載されているそれぞれの店舗の価格情報（店舗名、価格、送料が分かれば送料、在庫状況が分かれば在庫状況、商品ページへのリンク）を自動で取り込んでください。商品の説明文などの商品情報そのものを取り込むのではありません。`
- **調査対象ON/OFF**: `products.search_new`（既定ON）／`products.search_used`（既定OFF）（migration 0008）。商品フォームの価格調査セクションと、商品カードの「価格調査の設定」折りたたみの両方で切り替えられる。価格調査が有効で両方OFFの場合はフォームでエラーにする。`runSearchForProduct` はONの区分だけを別々に検索し（中古は「中古」を含むクエリ＋中古マーケット向けクエリ）、候補ごとに区分を判定して保存する。対象OFFの区分が混ざった結果は保存しない。中古バケットでは、中古である根拠（本文の「中古」表記、推論の中古判定、中古マーケットのドメイン等）がある候補だけを中古として保存し、根拠のない混ざった新品ページは保存しない（誤表示防止）。通知判定の主対象は新品ONなら新品、OFFなら中古（中古価格を新品の最安と比較して誤通知しないため）。
- **区分の保存とフィルタ**: `findings.condition`（new/used/unknown）と `offers.condition`（new/used、既定new）に区分を保存。UIは調査候補リストと店舗価格リストの両方に「すべて／新品（n）／中古（n）」フィルタを持ち、各行に新品／中古バッジを表示する。商品カードには新品最安／中古最安（店舗名つき）も併記し、「商品同士を比べる」にも新品最安・中古最安を出す。最安（bestEffectivePrice）はONの区分のオファーだけから計算する。オファーの手入力フォームでも区分（新品／中古）を選べる。調査候補は上限を20件→30件に拡張（2区分分）。
- **価格.com取込（価格情報のみ）**: 対象は価格.com（kakaku.com）の商品ページ `https://kakaku.com/item/K000…/`。掲載ページの特定は、商品に保存された `products.kakaku_url`（編集フォームで直接入力可）を優先し、無ければWeb検索（JAN→商品名→型番の順で「価格.com」を検索し、タイトル/スニペットが商品と一致する item ページ）で探す。取得はページを直接 fetch し、Shift_JISを明示デコードして店舗リスト（`p-priceList_item`）を決定的にパースする：店舗名（<h3>形式とテキスト形式の両対応）、価格、送料（「無料」→0、「1,280円〜」→1280、分からなければ送料テキストをメモに残し0扱い）、在庫・発送目安テキスト（在庫なし系でなければ在庫あり扱い）、ポイント（円相当）、店舗の商品ページへのリンク（価格.comフォワーダの Url パラメータを復元、取れなければ価格.comのショップページ）。商品の説明文・スペック等の商品情報は取り込まない。
- **検証**: 実ページ https://kakaku.com/item/K0001692629/（UGREEN NASync DXP8800 Plus）の生HTMLでパーサーを検証し、掲載20店舗すべて（ラディカルベース ¥188,370〜ノジマオンライン ¥219,800、ポイント・送料つき）を抽出できることを確認した。
- **保存方式**: 取込分は `offers.source="kakaku"`（手入力・候補追加分は `source="manual"`）として自動管理し、再取込時は kakaku 分だけを最新の掲載内容で置き換える（manual 分には触れない）。実行タイミングは「価格を調べる」／自動再調査（新品ONのとき）＋商品カードの「価格.comから価格取込」ボタン（`importKakakuPrices` アクション）。掲載が見つからない場合は正直にその旨を表示し、編集フォームから価格.com URLを直接入力できる。

## 最安表示は新品・中古を混ぜない：分けて表示＋表示区分の切り替え (changed 2026-11-21 per user request)
- **Verbatim request**: `最安 実質価格の欄は中古と新品が混ざった形で表示されてしまいますか？／分けるか表記を切り替えるものが必要ですね`
- **従来の問題**: 商品カード見出しの「最安 実質価格」は新品・中古を通じた最安（調査対象ONの区分のプール）で、どちらの区分の価格か表示からは分からなかった。並び替え（最安順／目標に近い順）・目標達成判定・店舗価格リストの「最安」バッジと「2位より安い」比較・価格推移グラフも同じ混在ベースだった。
- **変更（表示）**: 見出しの混ぜた最安を廃止し、新品最安・中古最安を区分バッジ付きの別ブロックで表示する（店舗名・目標価格との差も区分ごと）。価格比較タブ上部に「最安の表示」切り替え（新品・中古を分けて表示＝既定／新品のみ／中古のみ）を追加し、カード見出し・商品同士を比べる・並び替え・目標達成表示すべてがこの区分に従う。両方表示時の代表価格（並び替え・目標判定用）は新品優先で、中古しかない商品だけ中古を使う（値を混ぜることはしない）。店舗価格リストのバッジは「新品最安」「中古最安」を区分ごとに付け、「2位より安い」は同じ区分の中だけで比べる。目標達成の表示には達成した区分（新品／中古）を必ず併記する。
- **変更（履歴）**: `price_history` に区分別の最安（`best_new_effective_price` / `best_new_store` / `best_used_effective_price` / `best_used_store`、migration 0009）を追加し、`snapshotProduct` が区分ごとに記録する。推移グラフも区分別に描き、表示区分の切り替えに従う。区分別の記録が2件未満の間だけ、過去の混在記録を「新品／中古を分けていない過去の記録」と明記して表示する。従来の `bestEffectivePrice` / `bestStore`（混在）は互換のためサーバー応答に残すが、画面の見出し・比較には使わない。
- **据え置き**: 通知判定（サーバー側）は従来どおり主対象区分（新品ONなら新品、OFFなら中古）ベースで変更なし。今回の変更は表示と履歴記録のみ。

## オークション／フリマ調査：定額出品のみ対象 (added 2026-11-21 per user request)
- **Verbatim request**: `調査対象に、オークション/フリマも対象にしてほしい。ただし入札ではなく定額出品のみ対象`
- **区分モデル**: 新品／中古に続く3つ目の調査区分として `condition = "marketplace"` を追加（offers／findings共通）。チャネル区分として新品・中古とは混ぜない：最安表示（分けて表示／新品のみ／中古のみ／フリマ・オークションのみ）、並び替え・目標判定の代表価格（新品→中古→フリマの優先順）、店舗価格の最安バッジと2位比較、価格推移（migration 0010で `price_history.best_marketplace_*` を追加し区分別に記録）すべて区分ごと。通知の主対象は新品→中古→フリマの順で最初にONの区分。
- **ON/OFF**: `products.search_marketplace`（既定OFF、migration 0010）。商品フォームと商品カードの「価格調査の設定」の両方で切り替えられる。価格調査が有効で3区分すべてOFFならフォームでエラー。調査候補の保持上限は30件→45件に拡張（3区分分）。
- **定額のみの判定（入札は対象外）**: メルカリ／ラクマ（fril.jp）／PayPayフリマ／Yahoo!フリマは仕組み自体が定額のため、そのドメインの出品は定額として扱う。ヤフオク（auctions.yahoo.co.jp）は「即決価格」等の定額で買える根拠がある出品だけ対象にし、入札のみの出品は除外する（価格は現在価格ではなく即決価格を採用するよう推論プロンプトでも指示）。推論にも出品形式（fixed_price／auction_bid）を判定させ、auction_bid はどのバケットでも候補にしない。定額の根拠が無い出品、売り切れ出品（タイトル明示）も候補にしない。フリマON時は新品・中古バケットに混ざったフリマ出品を専用バケットへ寄せ、二重保存しない。
- **検索クエリ**: JAN→型番→商品名の順で「メルカリ」「ラクマ PayPayフリマ Yahooフリマ」「ヤフオク 即決価格 定額」を検索。中古バケットと同様、「この商品の出品である」ことが確認できた候補だけを保存する。各候補のメモに「定額出品のみ対象（入札は対象外）」を明記。
- **手入力**: オファー追加・編集フォームでも区分に「オークション/フリマ（定額出品）」を選べる（定額で買える出品だけを登録する旨を注記）。
- **検索チャネルの実測（2026-11-21 probe-ctxで検証）**: Web検索ではメルカリ個別出品（jp.mercari.com/item/…）やPayPayフリマ個別出品（/item/…）は商品によっては現れるが、ラクマ（fril.jp）の結果はほぼ /s?query=… の一覧ページで、SOLD OUT含む複数出品の価格が混在する。そのため一覧ページ（isListingListPage：フリマ各サイトの /item/ 以外など）は価格が特定できないため候補にしない。ヤフオクの個別出品ページはこの検索チャネルではほぼ現れなかった（現れた場合は即決価格の根拠で判定する）。商品名の型番トークンが短い場合（Mac mini M4の「M4」等）でも拾えるよう、英数字トークン照合（2件以上＋数字含むトークン必須）と短縮名クエリ（括弧内仕様を展開）を追加。個別出品が検索に現れない商品では候補0件が正直な結果になる。対象は出品ページ自体がフリマ／オークションのドメイン（メルカリ／ラクマ／PayPayフリマ／Yahoo!フリマ／カロット／ジモティー／ヤフオク）にあるものに限る：実測でメルカリ出品を転載した海外サイトが検索結果に出たため、本文に「メルカリ」とあるだけの転載・まとめページは出品として扱わない。検証：サンドボックスで Nintendo Switch（フリマのみON）→ メルカリ個別出品2件→転載除外後は正規のメルカリ出品のみ残る形で再検証。
- **最安の表示は複数選択チェック式（2026-11-21 追加変更・ユーザー指定）**: 従来の単一選択（分けて表示／新品のみ／中古のみ／フリマのみ）をやめ、新品・中古・オークション/フリマ（定額）の3区分から表示したいものだけを複数選択できるチェック式にした。既定は3区分とも選択（＝分けて表示）。例えば中古とオークションだけを選べばその2区分の最安だけが表示される。少なくとも1区分は常に選択（最後の1つは外せない）。選択は商品カードの最安表示・商品同士を比べる・並び替え・目標達成表示・価格推移グラフすべてに反映し、代表価格は選択中の区分だけから新品→中古→フリマの優先順で取る。

## 中古・フリマ抽出漏れの修正＋候補／店舗価格リストの折りたたみ (fixed 2026-11-21 per user report)- **Verbatim report**: `Mac mini（M6・16GBメモリ・256GB SSD）を価格を調べるで情報を取得しても中古、オークションの対象出てきません／ちゃんと抽出できてますか？／また候補のリストが長すぎます、折りたためるようにしないと監視対象の商品が複数あると情報を見るのに苦労しませんか` ＋追加要望：価格順の店舗価格リスト（オファー一覧）も折りたためるようにすること。
- **実測した原因（証拠スナップショット＋probe-ctxで再現）**: 商品ID 3（Mac mini M6、JAN 4549995675993／型番 MHQK4J/A、新品・中古・フリマすべてON）の候補は新品30件・unknown11件・中古0件・フリマ0件だった。バケット内の結果収集が「全体で12件に達したら打ち切り」だったため、先頭のJANクエリ（`4549995675993 中古 価格`）が無関係な海外ページを12件返した時点で中古・フリマ専用クエリが一切実行されていなかった。実際に全クエリを流すと、中古ショップ経由で実在の中古候補（じゃんぱら楽天市場店の Mac mini M6 MHQK4J/A 販売ページ）が検索結果に現れることを確認した。フリマについては全クエリを実行してもメルカリ等の個別出品ページ自体が検索結果に現れなかったため、この商品では0件が正直な結果（現れた場合は拾えるようになった）。
- **修正（runSearchForProduct）**: ①結果収集はクエリごとに上限6件で全クエリから集め、推論対象は12件に拡張。区分に合った実在ページ（フリマ区分＝フリマURL、中古区分＝中古表記・中古ショップ）をランキングで優遇。②中古ショップ（じゃんぱら／ハードオフ／ソフマップ／ブックオフ等）の販売ページを中古の根拠として認め、同ショップの「未使用品」も中古区分として保存（推論プロンプトにも明記）。中古バケットの同一商品照合に仕様トークン照合（2件以上＋数字トークン）を追加。③買取価格・買取査定ページは購入価格ではないため全区分で除外。④再調査のたびに同じ候補が重複保存されリストが増殖していた問題も修正：保存済み候補（URL／タイトル）と重複するものは再保存せず、保存後の整理で既存の重複行も最新1件に集約。
- **UI折りたたみ**: 調査候補リストは「価格を調べる」実行後も自動で開かない（件数の通知のみ）。開いた場合も既定は先頭5件＋「候補をもっと見る（残りn件）」、押せば全件表示・再度たためる。店舗価格リスト（価格順オファー一覧）も既定は先頭3件＋「店舗価格をもっと見る（残りn店舗）」に変更し、同様にたためる。区分フィルタと組み合わせても同じ折りたたみが効く。

## サイト別個別検索の実装：Yahoo直接取得＋中古大手の店舗別クエリ (added 2026-11-21 per user request)
- **Verbatim request**: `おそらく、Web検索サイトのクローラーによるものと、あとは個別検索を実装しないとダメそう／例えば中古はじゃんぱら、イオシスその他大手があれば対象／フリマは、メルカリ、ラクマ、Yahooフリマ、ジモティー、ヤフオク`
- **実測した各サイトの取得可否（2026-11-21 probe で検証）**:
  - **Yahoo!オークション検索ページ（auctions.yahoo.co.jp/search/search?p=…）は直接取得可能**：HTMLに埋め込まれた出品JSON（auctionId／title／price／buyNowPrice／bidCount／isFleamarketItem／seller.type）から出品・価格を決定的にパースできる。同じ検索結果に Yahoo!フリマ（旧PayPayフリマ、z始まりID）の定額出品も混ざって返る。
  - **メルカリ／ラクマ（fril.jp）の検索ページは直接取得不可**：200応答でも出品データを含まない空シェル（JS描画＋ボット対策）。`site:` 指定のWeb検索もこの検索チャネルでは0件になることを確認。
  - **中古大手の自社ECも直接取得不可**：じゃんぱら（セッション必須＋403）、イオシス（403）、ソフマップ（エラー画面へ遷移）、ハードオフ ネットモール／ブックオフ（JS描画で結果が含まれない）、楽天市場検索（空応答）。ジモティーは検索URL形式が変わっており直接取得できなかった。
- **実装（Yahoo個別検索）**: フリマON時、`runSearchForProduct` が型番→商品名の最大2キーワードでYahoo検索ページを直接取得し（`fetchYahooSearchItems`／`parseYahooSearchItems`）、出品を候補として保存する。Yahoo!フリマ出品は表示価格＝定額価格、ヤフオクは buyNowPrice（即決価格）がある出品だけを対象とし、即決価格が無い入札のみの出品は除外する（従来の定額のみルールを直接取得でも厳密に適用）。保存先は従来どおり marketplace 区分で、メモに出所を明記する（当初は「Yahoo!フリマの個別検索で取得／ヤフオクの個別検索で取得（即決価格）」としていたが、下記の表記修正で短い表記「ヤフオクの検索から判別」に統一済み）。
- **Yahoo照合は汎用バケットより厳格化**：Yahoo検索は緩いマッチで別モデル（M1／M2／旧世代Mac mini等）を大量に返すため、識別子・型番系トークン・チップ名（M6等）の強トークン一致を必須とし、商品名の容量スペック（16GB／256GB）と矛盾する容量表記があるタイトルは別仕様として除外する。初回実装では別モデルが10件混入したため、この厳格化後に再検証して正しい出品だけが残ることを確認した。
- **実装（中古大手の店舗別クエリ）**: 直接取得ができない中古大手については、中古バケットに店舗ごとの個別クエリ（`{ブランド}{型番 or 商品名} {店舗} 中古`、対象：じゃんぱら／イオシス／ソフマップ／ハードオフ／ブックオフ）を追加し、`hasUsedShopEvidence` の対象にイオシス（iosys／イオシス）を追加、店舗ドメイン（janpara.co.jp／iosys.co.jp／sofmap.com／bookoff.co.jp 等）を中古の根拠として認めるようにした。メルカリ／ラクマ／ジモティーは従来の汎用クエリ＋ドメイン判定でカバーを続ける（個別出品が検索に現れた場合のみ拾える、という制約は変わらない）。
- **検証（サンドボックス）**: 商品ID 3（Mac mini M6）で候補を消去して再調査：フリマ候補は従来0件→正しい Yahoo!フリマ出品2件（137,000円／138,000円、型番 MHQK4J/A 一致）だけが保存され、別モデルの混入なし。中古はじゃんぱら楽天市場店の未使用品1件（価格はページ抜粋に無いため未取得のまま）。商品ID 1（UGREEN）でもヤフオク即決の実在出品1件（149,800円）が新たに拾えた。

## Yahoo取得表記の是正：短い表記「ヤフオクの検索から判別」に統一 (fixed 2026-11-21 per user report + wording instruction)
- **Verbatim report**: `ヤフオクの検索で取得 が現状を正しく表していない？` → follow-up wording instruction: `文言は「ヤフオクの検索から判別」としてください。ヤフオクの検索ページ1か所の取得結果から、ヤフオク出品とYahoo!フリマ出品を判別して振り分けている、という現状を表す短い表記です。これまでの候補の注記も含め、この表記に統一してください。`
- **実態**: Yahoo系の直接取得はヤフオクの検索ページ1か所（`https://auctions.yahoo.co.jp/search/search?p={キーワード}`）だけ。ヤフオクとYahoo!フリマをサイト別に検索はしていない。返ってきた埋め込みJSONに混ざるヤフオク出品とYahoo!フリマ出品（z始まりID／isFleamarketItem等で判定）を後から判別して振り分け、URLも振り分け後に作り分けている。キーワードは最大2件（型番先頭1件＋商品名、空きがあれば短縮名）、JANは使わない、保存は最大10件。
- **従来表記の問題**: 候補メモが「Yahoo!フリマの個別検索で取得」「ヤフオクの個別検索で取得（即決価格）」「（Yahoo個別検索）」と分かれており、2サイトを別々に検索しているように読めた。
- **修正（最終表記はユーザー指定の「ヤフオクの検索から判別」）**: 新規候補のメモを「ヤフオクの検索から判別（Yahoo!フリマ出品）」／「ヤフオクの検索から判別（ヤフオク出品・即決価格）」に統一し、識別子一致の注記も「（ヤフオクの検索から判別）」「検索：ヤフオクの検索から判別」に変更。出品先（store）の区別（Yahoo!フリマ／ヤフオク）は判別結果として従来どおり保持する。既存候補のメモは migration 0011（旧「個別検索」表記→中間表記への置換）＋ migration 0012（中間表記・旧表記いずれからも最終表記「ヤフオクの検索から判別」へ統一）で是正する。画面にも、候補リスト末尾とページ末尾の注記で「ヤフオクの検索から判別＝ヤフオクの検索ページ1か所の取得結果から判別して振り分け（別々検索ではない）」と明記した。

## 第4の区分「オークション（入札）」の追加 (added 2026-11-21 per user request)
- **Verbatim request**: `入札の区分を追加して、これにより定額2件、入札1件が価格の一覧に出るようにしたい`（ヤフオクの3出品パターン：即決価格商品（入札価格もあり）と即決価格＝入札開始価格の2件は定額区分に即決価格で、オークション出品のみの1件は入札区分に現在の入札価格で出す。即決価格がある出品は入札区分に出さない＝重複させない）
- **区分モデル**: `condition = "auction"` を新品／中古／フリマ・オークション（定額）に続く4つ目の区分として追加（offers／findings共通、文字列カラムのため値の追加のみ）。定額とは混ぜない：区分ごとの最安ボックス、候補リストと店舗価格リストのフィルタ・バッジ、「最安の表示」の複数選択チェック（既定は4区分とも選択、最後の1区分は外せない）、並び替え・目標価格との差・商品同士の比較・価格推移（migration 0014で `price_history.best_auction_*` を追加し区分別に記録）すべて区分ごと。代表価格の優先順は新品→中古→フリマ定額→入札。通知の主対象には入札価格を使わない（変動するため）。
- **収集経路**: 入札区分はフリマ／オークション調査（searchMarketplace）がONのときに収集し、主経路はヤフオクの検索ページ1か所の直接取得（`fetchYahooSearchItems`／`parseYahooSearchItems`）。汎用Web検索からは現在の入札価格と終了日時が確実に取れないため収集しない（従来どおり入札のみの出品は汎用検索バケットでは除外）。売り切れ・一覧ページ・転載ページは従来どおり除外。
- **ヤフオク3パターンの振り分け（直接取得）**: Yahoo!フリマ出品→定額区分（表示価格）。ヤフオクで buyNowPrice（即決価格）あり→定額区分に即決価格（入札価格があっても入札区分には出さない）。ヤフオクで即決価格なし→入札区分に現在の入札価格（price）。候補の注記はユーザー指定の「ヤフオクの検索から判別（ヤフオク出品・入札価格）」。
- **終了日時**: ヤフオク検索JSONの `endTime`（ISO文字列。2026-11-21に実ページで項目の存在を実測：例 `2026-11-22T21:37:07+09:00`）を `findings.ends_at`／`offers.ends_at`（migration 0014）に保存し、候補・店舗価格・最安ボックスで価格と一緒に表示する。手入力のオファーでも区分「オークション（入札）」と終了日時を登録・編集できる（候補からオファー追加時に終了日時を引き継ぐ）。
- **候補保持上限**: 4区分分に合わせて45件→60件に拡張（保存後の整理・表示側のsliceとも）。
- **使い方モーダル**: 入札区分の説明（現在の入札価格で表示すること、終了時に変動すること、即決ありは定額に出して重複させないこと）を追加。

## Long-term data behavior
- **Refresh policy**: 10-minute cron (`space_action` → `dailyRefresh`, interval-aware as above) re-runs web search for due products flagged `watch=true`, stores new findings, and appends a price-history snapshot of each product's current best effective price. Manual refresh button per product and globally. Staleness shown via `last_checked_at` per product/offer.
- **Growth**: Products/offers/findings/history grow only from user entry or search the user triggered (plus the daily watch refresh). Findings capped per product (keep latest 20, prune older in refresh). History one snapshot per product per day max.
- **Ordering**: Offers sorted by effective price ascending (本体価格 + 送料 − クーポン − ポイント還元額). Products default sorted by updated_at desc; UI offers sort by best price, target gap, name.
- **Time semantics**: checked_at / found_at stored as instants, rendered viewer-local (JST). Effective price is a computed display value, never stored as a claim.

## Imagery
Imagery not needed: this is a data-dense comparison/ledger tool; products are user-registered items with no verified photo source per item, and inventing product photos would misrepresent real goods. Category glyphs (Lucide-style inline SVG/icons via CSS) carry visual identity instead. Users may paste an image URL per product, rendered only if provided.

## Rejected approaches
- **Tried**: Seeding the known UGREEN DXP8800 Plus watch data from memory as the first product
  **Why rejected**: User explicitly chose the generic multi-product space over the UGREEN-specific dashboard; seeding it would override that choice. Artifact starts empty with an honest empty state and quick-add form.
- **Tried**: Auto-scraping store pages and overwriting offer prices on refresh
  **Why rejected**: Store pages block/vary and snippet prices can be stale or variant-specific; auto-overwrite would present unverified numbers as the user's records. Search results land as labeled findings with source links and timestamps; user confirms before they become offers.

## 商品コード・型番による検索精度向上＋登録時の自動取得 (added 2026-11-20 per user request)
- **Verbatim request**: `商品の検索をより正確に、例えば今監視しているNASは以下の情報を持っています／UGREEN NASync DXP8800 Plus: JAN 4595555318077、製品型番 DXP8800 Plus / DXP8800PLUS、メーカー型番 55220 / 55220B / UGR-NA-000005` ＋ follow-up `登録時に入力するのは大変です／一部を入力または未入力で、自動取得など考えられませんか？`
- **保存**: `products.jan_code / model_numbers / manufacturer_codes` (migration 0007). 型番・メーカー型番はカンマ区切りで複数保持。JANは数字のみ正規化＋チェックディジット検証（不正なJANは保存しない）。
- **登録は手入力不要**: すべて任意。商品名だけでも登録可。`createProduct(autoLookupIdentifiers=true が既定)` は不足分だけを `lookupIdentifiersInternal` でWeb検索→推論抽出→「検索結果本文に実際に現れた値だけ採用＋JANはチェックディジット検証」で補完し、`autoFilled` として返す（失敗しても登録は止めない）。一部入力時は入力値を優先し、残りだけ補う／型番はマージする。
- **フォームの自動取得ボタン**: `lookupProductCodes` アクションで保存前にプレビュー取得し、取得元リンクを表示。空欄のまま登録してもサーバー側で再試行される旨を明記。
- **既存商品**: カードの「JAN・型番を自動取得する」→ `autoFillProductIdentifiers` が空欄だけ補完（入力済みは上書きしない）。
- **価格検索への利用**: `runSearchForProduct` は JAN → 型番（最大2）→ メーカー型番 → 商品名 の順に複数検索し重複排除。識別子がタイトル/スニペットに一致した候補を優先（JAN +100／型番 +40／メーカー型番 +25）、推論が別商品と判定した候補は除外、最安候補は識別子一致／同一判定のあるものを優先。各候補の pointsNote に「識別子一致：…（…で検索）」を記録して根拠を表示。
- **UGREENへの反映**: ユーザーが提示した正確なコードは `applyUserProvidedIdentifiers` を post-submit で1回実行し、既存の DXP8800 Plus 商品に反映する（提示値そのものを使用し、推測値は混ぜない）。
- **JANの自動確定ルール（監査指摘で厳格化）**: 自動取得のJANは、チェックディジット検証に加え「日本のJAN（45/49始まり）かつ 複数ソースに出現 or 日本の販売店・価格比較ドメインに出現 or 公式製品ページに出現」を満たす場合だけ自動確定する。海外EANや単一ソースのJANは `janCandidate`（候補）として返すだけで自動保存しない。ユーザーが手入力したJANは従来どおりチェックディジット検証のうえ保存する。

## デフォルト表示の見直し：店舗価格は非表示が既定＋本当に必要な情報だけを最初に出す (changed 2026-11-21 per user request)
- **Verbatim request**: `店頭価格の表示、デフォルトだと3件だけどデフォルトは非表示で良いです／これは最安値表示のところでまずいくらであるかをチャックして、他の商品価格調査を見たい時はスクロールを増やす要因では／同じような観点で、デフォルトで本当に必要な情報のみを表示しているか見直そう`
- **店舗価格（オファー一覧）**: 既定は非表示に変更。商品カードには件数サマリ（総件数＋新品／中古／フリマ内訳）と「店舗価格を見る」ボタンだけを出し、最安は上の最安ブロックで確認できる前提とする。「店舗価格を見る」で区分フィルタ＋一覧が開き、開いた中では従来どおり先頭3件＋「もっと見る／たたむ」で全件切替、「閉じる」で再び隠せる。店舗価格が0件の場合は従来どおり空の案内文を1行表示。
- **同じ観点での見直し（既定で出す／隠すの線引き）**:
  - 既定で出す（最初に必要な情報）：商品名、最安ブロック（区分ごと・店舗名・目標との差）、目標達成／入荷の可能性バッジ、最終調査時刻、店舗価格の件数サマリ、入荷監視の状態バッジ・最終／次回チェック・監視エリアの判定ラベル（1行）。
  - 既定では隠す（見たいときだけ開く）：店舗価格一覧（今回変更）、価格推移グラフ（「価格推移を見る」トグルを追加し既定は非表示、描画データが2件未満ならトグル自体を出さない）、入荷監視の監視エリア抜粋文と検出キーワード（「監視エリアの詳細を見る」トグルを追加し既定は非表示。判定ラベルだけは常時表示）。
  - 既に折りたたみ済みで据え置き：調査候補リスト（ボタンで開く＋先頭5件）、入荷監視の差分・履歴、商品同士の比較。価格調査の設定も折りたたみ据え置きだが、実装を native details から条件レンダリング式トグルに変更した（閉じている間の内部コントロールがカード外にはみ出して計測され、スマホで操作不能と判定されたため。中身は開いたときだけ描画する）。
  - 最安ブロック下の説明文は「最終調査：…」だけに短縮（区分表示の説明は上部の「最安の表示」コントロール側で分かるため重複を削除）。
- **据え置き**: サーバー・スキーマ・検索ロジックは変更なし。表示状態はクライアント側の開閉状態（showOffers／showPriceHistory／WatchCardのshowFocusDetail）のみで、既定はすべて閉。

## 型番・メーカー型番の自動確定ルールの統一 (added 2026-11-20 per user request)
- **Verbatim request**: `直す方向で／ただ、自動取得で特定に使う情報は公式の製品情報ページまたは生成AIからの回答にするといった案もあるかも` → follow-ups: `出典も一緒に表示してユーザーが確認してから確定できるようにするのは操作が煩雑になるのでやめる。自動確定するのは、公式ページや販売ページで商品名と一緒に確認できたコードだけにする。これのみにする` / `あとは登録後に自分で編集できるようになっていれば良いと思う`
- **背景（監査指摘）**: 従来の型番検証は「全検索結果のどこかに1回出た」だけ、メーカー型番は「型番と同じ結果に現れた」だけで確定していたため、型番欄にメーカー型番「55220B」、メーカー型番欄に別モデルの「35127B」が混入しうる状態だった。
- **確定条件は1つだけ**: 型番・メーカー型番とも、「公式ページまたは販売ページで、商品名（その識別トークン）と一緒に確認できたコード」だけを自動確定する。商品名自体に含まれる型番トークン（ユーザーが入力した情報）も確定扱い。それ以外は自動保存しない。
- **公式ページの扱い**: ブランドの公式ドメイン（ブランド名／商品名先頭語がドメインに含まれる）でこの商品を指すページを公式として特定し、本文を直接取得（`fetchPageText`）して照合に使う。生成AI（推論）の抽出は公式ページ本文を最優先の根拠として渡し、抽出結果はそのまま信用せず上記の単一条件で照合してから採用する。
- **取り違え防止**: コード近傍のラベル（「メーカー型番：…」等）を読み、メーカー型番とラベルされたコードは型番欄に入れない（`labelHintForCode` で振り分け直す）。
- **UIは煩雑にしない**: 出典リンクや未確定候補を並べてユーザーに確認してもらうフローは採用しない。フォームの自動取得は確定したコードだけを入力し、メッセージも「商品名と一緒に確認できたコードを自動入力しました」の形に簡素化。取得元の表示は削除した。
- **登録後の編集**: JAN・型番・メーカー型番は登録後も商品の編集フォームでそのまま編集できる（既存機能。サーバー側でJAN検証・正規化）。自動確定されなかったコードは、ユーザーが分かった時点で編集から追加できる。
- **JANも単一条件に統一（2026-11-20 追加修正・監査指摘対応）**: 従来JANは「日本のJANが検索結果に2件以上出現 or 販売店出現 or 公式出現」で確定しており、合意より緩かった。現在はJANも型番と同じ単一条件のみ：チェックディジット検証＋日本のJAN（45/49）＋「公式ページ（ブランド公式ドメインでこの商品のページとして特定し本文を直接取得）または販売ページ（ヨドバシ／ビックカメラ／Amazon.co.jp／楽天／価格.com等の販売ドメインで、タイトルが商品名に一致したページは本文も直接取得）で、商品名トークンと一緒に確認できた場合」だけ `janVerified=true` とし、`janCode = janVerified ? candidate : null` の最終代入で確定する。出現回数は候補の優先順位付けだけに使い、確定条件には使わない。推論が返したJANも同じ単一条件で照合した場合だけ採用する。最終保存経路（`createProduct` の autoFilled、`autoFillProductIdentifiers`、フォームの `lookupProductCodes` 自動入力）はすべて検証済みフィールド（janCode/modelNumbers/manufacturerCodes）だけを保存・入力し、候補（janCandidate/modelCandidates/manufacturerCandidates）は保存しないことをコードで確認済み。

## 操作メニューの折りたたみ (changed 2026-11-21 per user request)
- **Verbatim request**: `各商品価格調査結果の下に操作メニュー的なものがあります／これも折りたたみにしても良く無い？`
- **対象**: 各商品カード下部の操作ボタン群（価格を調べる／価格.comから価格取込／＋店舗価格／＋入荷監視／店舗URLで入荷監視／調査候補／比較に入れる／価格調査の有効・無効／アーカイブ切替／編集／削除）。従来は常時表示で、商品が複数あるとカードが縦に長くなり、最安の確認にスクロールが増える要因になっていた。
- **変更**: 店舗価格・価格推移と同じ方針で、操作メニューを既定で折りたたむ。折りたたみ時は「操作メニュー」ラベル＋候補件数（ある場合のみ）＋「操作を開く」ボタンだけの1行バーにする。開くとヘッダー（操作メニュー＋閉じる）と従来のボタン群をすべて表示し、「閉じる」で再び隠せる。表示状態はクライアント側の開閉状態（showActions）のみで、サーバー・スキーマ・各ボタンの動作は変更なし。調査候補パネル自体は従来どおり操作メニュー内のボタンから開閉し、パネル側にも閉じるボタンがある。

## ステータスはアクティブ／アーカイブの2種類に簡素化 (changed 2026-11-21 per user request)
- **Verbatim request**: `ステータスはアクティブかアーカイブといった、監視を終えて情報を保管しておきたいものと今監視しようとしているものの2種類で良く無いかな？`
- **従来**: 検討中（considering）／様子見・監視（watching）／購入済み（bought）／アーカイブ（archived）の4種類。新規登録の既定は検討中だった。
- **変更**: `products.status` の enum を `active`（アクティブ＝今監視している／これから監視する）／`archived`（アーカイブ＝監視を終えて情報を保管）の2値に変更し、既定は `active`。スキーマ（schema.ts）、createProduct／updateProduct のリクエスト検証、商品フォーム・絞り込み・カード表示すべてを2値に統一。
- **既存データの移行（migration 0013）**: considering／watching → active、bought → archived、archived はそのまま。商品・オファー・候補・履歴などの情報は削除せず、アーカイブ側に寄せた商品もそのまま保管される。
- **振る舞い**: アーカイブは自動の再調査（dailyRefresh）の対象外（従来の bought／archived 除外を archived のみに統一）。目標達成の表示・件数集計からもアーカイブは除く。一覧のステータス絞り込みの既定は「アクティブ」にし、アーカイブは絞り込み（アーカイブ／全ステータス）で見る。ヘッダーにアクティブ／アーカイブの件数内訳を表示。商品カードに「アーカイブする／アクティブに戻す」のワンタップ切替を追加し、アーカイブ済みカードは破線枠＋淡色＋「監視終了・保管中」表記で見分ける。編集フォームのステータス欄にも2種類の意味を注記。

## アーカイブ時は価格・入荷チェックを自動・手動とも止める (changed 2026-11-21 per user request)
- **Verbatim request**: `ステータスがアーカイブの場合は価格チェックは行わないでOK？また入荷チェックも行わなくなるよね？そこらへんの整合性は整理済み？直して（手動チェックも止める）`
- **従来の不整合**: 価格の自動再調査（dailyRefresh）はアーカイブを除外していたが、入荷チェック（ページ監視）の自動実行には商品ステータスの判定がなく、アーカイブしても有効な監視が間隔どおり動き続け入荷通知も出うる状態だった。手動の「価格を調べる」「価格.comから価格取込」「今すぐチェック」「すべて今すぐチェック」にもガードがなく、アーカイブ商品の操作メニューにもボタンが出ていた。ヘッダーの入荷監視件数もアーカイブ分を除いていなかった。
- **確定仕様**: アーカイブ済み商品は、価格調査・価格.com取込・入荷チェックのすべてを自動・手動とも行わない。情報はそのまま残り、アクティブに戻すと再開する。
- **サーバー（actions.ts）**: dailyRefresh のページ監視ループでアーカイブ商品の監視をスキップ（pageWatchesSkipped に数える）。searchPrices／importKakakuPrices／checkPageWatch はアーカイブ商品ならエラーを返す（「アクティブに戻してください」案内つき）。checkAllPageWatches はアーカイブ商品の監視をスキップ。loadPageWatches の返却に productStatus を追加。
- **クライアント（App.tsx）**: ヘッダーの入荷監視件数と「入荷の可能性」表示はアーカイブ商品の監視を除いて数える。アーカイブ商品の操作メニューでは「価格を調べる」「価格.comから価格取込」「＋入荷監視」「店舗URLで入荷監視」を出さず、理由と再開方法を1行で案内（店舗価格の手入力・候補・比較・編集・削除は従来どおり）。入荷監視カードには「アーカイブ中（チェック停止）」バッジと説明を表示し、「今すぐチェック」「有効にする／無効にする」・間隔セレクトを無効化、次回チェックは「—」表示。入荷監視フォームの商品選択ではアーカイブ商品に「（アーカイブ中）」を付け、選択時はチェックが止まる旨を注記。フォーム注記・アーカイブ時の通知文・商品情報内の表記も「価格・入荷チェックは自動・手動とも行いません」に統一。

## 長い説明文を「使い方」モーダルへ移動 (changed 2026-11-21 per user request)
- **Verbatim request**: `一番真下の注意文（中央寄せ）はこのままでいいけど、その上の各種説明は別で表示させた方がよくない？` → 追加指示で「ヘッダー（タブの近く）に『使い方』ボタンを置き、押したときだけモーダルで全文表示」に確定。
- **変更**: 価格比較タブ下部に常時表示していた長い説明文（実質価格の定義〜操作メニューの説明）をメイン画面から外し、ヘッダーに「使い方」ボタンを追加。押したときだけモーダルで全文（段落分け）表示する。最下部の中央寄せ注意文（「価格と在庫は登録・調査・チェック時点のものです…」）は従来どおり常時表示のまま残す。説明文は固定文言でデータ取得は伴わないため、モーダル化による取得コストの変化はない。
- **文言の追随**: モーダル内のアーカイブ説明は上記の確定仕様に合わせ、「アーカイブした商品は、価格調査・入荷チェックの自動チェックも手動チェックも行わず、情報はそのまま残ります。アクティブに戻すとチェックを再開します。」に書き直した。

## 定額出品は状態で新品／中古に判別して店舗価格に入れる (changed 2026-11-21 per user request)
- **Verbatim request**: `最安表示だけど、オークションの定額は新品、中古の判別をして販売店の価格のところに入れたいです。ただし表示ではオークションフリマを非表示にしたらそこから消したい`
- **新しい分け方**: 定額出品（ヤフオクの即決価格つき出品、Yahoo!フリマ・メルカリ・ラクマ等の定額出品）は、出品の状態情報から新品／中古を判別し、判別できたものは表示区分（findings.condition／offers.condition）を新品／中古にして店舗価格リストと最安ボックスに入れる。由来は新カラム `is_marketplace`（migration 0015、offers／findings）で保持し、UIでは出品元バッジ（「ヤフオク出品」「Yahoo!フリマ出品」等、URL・店舗名から判別）で示す。状態が判別できない出品だけが従来通り marketplace 区分に残り、その場合だけフリマ／オークションの最安ボックスも残る。
- **判別の根拠（実測済み）**: ヤフオク検索ページの埋め込みJSONには出品ごとに `itemCondition` があり、実測（2026-11-21、Mac mini／DXP8800 Plus検索）で `NEW`／`USED10`／`USED20`／`USED40`／`USED60`／`USED80` を確認した。NEW系＝新品、USED系＝中古を第一の根拠とし、欠落時はタイトルの状態表記（新品／未使用／中古等）で判別する。汎用Web検索の定額出品は推論の新品／中古判定→本文の決定的判定の順で判別する。根拠が無いものは推測で振り分けず状態不明（marketplace）のままにする。
- **「最安の表示」の切替の意味変更**: オークション／フリマのチェックは「表示する区分」の選択ではなく、フリマ由来の出品を新品／中古の表示に含めるかの切替になった。OFFのときはフリマ由来の出品（状態不明のフリマ区分を含む）を店舗価格リストから消し、最安・並び替え・目標判定・比較の計算からも除く（クライアントがオファー一覧から最安を再計算する）。「最後の1区分は外せない」ルールは表示区分（新品・中古・オークション入札）の中だけに適用し、フリマ由来の切替は自由にON/OFFできる。件数表示（店舗価格 N件の内訳＝新品／中古／フリマ状態不明／入札＋「新品・中古のうちフリマ由来 n件」）とフィルタも新しい分け方に合わせた。オークション（入札）区分は変更なし（フリマ由来トグルの対象外）。
- **既存データの付け替え**: migration 0015で既存の marketplace 行に is_marketplace=1 を立てる（区分自体は状態不明のまま）。次回調査で同じ出品が新品／中古に判別できた場合は、重複保存せず既存の候補行と同URLのオファー（フリマ区分のままのもの）の区分を付け替える（reclassifyExisting）。価格推移の marketplace 系列は今後「状態不明のみ」の最安を記録する（過去の記録は定額全体の最安で、そのまま残す）。
- **手入力**: オファー追加・編集フォームで新品／中古を選んだ場合に「オークション/フリマの出品（定額）」チェックで由来を残せる。区分「オークション/フリマ（定額・状態不明）」は状態が分からない出品専用になった。
- **使い方モーダル**: 新しい分け方（判別して新品・中古に入れる／出品元バッジ／状態不明だけフリマ区分に残る／フリマ由来切替の意味とOFF時の消え方／最後の1区分ルールの適用範囲）を書き直した。

## 定額／入札は区分ではなく出品の属性に統一 (changed 2026-11-21 per user request)
- **Verbatim request**: `最安値価格は新品か中古か両方のみを選択可能に。その上で、オークション／フリマの物を含めるかどうかにしましょうか。調査対象も、最安値表示も（定額か入札かは最安値表示の詳細に表示させるだけでそれ以外の区別はいらないのでは？）` → 確定：`最安の数字は定額だけ、入札は詳細に表示`
- **区分モデルの変更**: 第4の区分「オークション（入札）」（condition="auction"）を廃止。新カラム `is_bid`（migration 0016、offers／findings）を追加し、定額／入札は出品ごとの属性にした。区分は新品／中古／フリマ・オークション（状態不明）のみ。入札出品も定額と同じく状態（itemCondition→タイトル）で新品／中古に判別し、判別できないものはフリマ／オークション区分に残す。既存の condition="auction" 行は migration 0016 で is_bid=1・is_marketplace=1・condition="marketplace"（状態不明）に付け替え、次回のヤフオク直接取得で同じ出品が再取得されたときに価格・終了日時・状態判別を最新化して新品／中古へ寄せる（保存済み候補の重複保存はしない）。
- **最安の数字は定額だけ**: クライアントの区分別最安（conditionBests）とサーバーの listProducts 集計・snapshotProduct・通知基準（bestOffer）はすべて定額出品（is_bid=false）だけから計算する。入札の最安は最安ボックスの詳細に「入札の最安 ¥X（出品元バッジ（入札）・終了日時）※最安の数字には含めていません」と表示し、その区分に定額出品が1件もない場合だけ、見出しを「最安 入札価格（定額出品なし）」として入札の最安を数字にする。目標達成の判定は定額の最安だけで行う（入札価格では達成にしない）。並び替え・比較の代表価格は表示される数字（定額優先、無ければ入札）を使う。
- **「最安の表示」**: 新品・中古のチェック（既定は両方選択、最後の1つは外せない）＋「オークション/フリマを含める」切替（自由にON/OFF可、OFFでフリマ由来の定額・入札とも店舗価格と最安から除く）の2要素だけにした。調査対象（商品ごと）も同じ分け方：新品を調べる／中古を調べる／オークション・フリマを含める。
- **表示の追随**: 「オークション（入札）」の最安ボックスは廃止。店舗価格リストと候補リストのフィルタは新品／中古／フリマ状態不明に統一し、各行に出品元バッジ（「ヤフオク出品（定額）」「ヤフオク出品（入札）」等）と定額／入札の表示、入札なら終了日時を付ける。定額が無い区分の入札最安行には「入札の最安」バッジ。件数表示の内訳は「新品／中古／フリマ状態不明、うち入札 n件」に変更（候補ボタンも同様）。手入力フォームは区分（新品／中古／状態不明）＋出品形式（定額／入札）の選択に変更し、入札なら終了日時を登録できる。
- **価格推移**: 新品／中古（と状態不明の定額）ごとに定額だけの最安を記録する。入札価格は記録しない（best_auction 列は過去の記録の互換用に残し、新規記録では null。グラフも新品／中古系列だけを描く）。
- **通知**: 従来どおり入札価格は通知判定（minCandidate／基準最安）に使わない。searchPrices の応答は auctionFound を bidFound（入札出品の保存件数）に改名し、画面の件数文も「うち入札 n件」に合わせた。
- **使い方モーダル**: 新しい分け方（最安の表示の2要素／定額・入札は属性で詳細表示のみ／最安の数字は定額だけ・定額なしの場合だけ入札を数字にする／入札も状態判別する／価格推移は入札を記録しない）を書き直した。

## フリマ状態不明の区分を廃止：新品と判断できない出品はすべて中古 (changed 2026-11-21 per user instruction)
- **Verbatim instruction**: `新品と判断できないものは全て中古判定で良いです` → 追加指示：件数表示は「店舗価格 22 件（新品 21／中古 1）、フリマ出品 1 件」の書式（フリマ出品＝フリマ由来の件数、0件なら省略）。画面上の「オークション」「オークション／フリマ」表記はすべて「フリマ」に統一（出品元の名称ヤフオク等と「入札」「入札価格」の仕組み表記はそのまま）。
- **新しい振り分けルール**: フリマ由来の出品（定額・入札とも）は、出品の状態情報で新品と判断できる根拠（ヤフオク検索データの itemCondition が NEW 系、タイトル・本文の新品表記など）があるものだけ新品とし、状態情報がない／判別できないものはすべて中古とする。「フリマ状態不明」区分（condition="marketplace"）は廃止し、保存する区分は新品／中古だけになった（schema の enum からも除去）。フリマ由来は is_marketplace フラグと出品元バッジで従来どおり保持する。
- **実装**: 汎用Web検索のフリマバケットとヤフオク直接取得の両方で、判別不能時のフォールバックを中古に変更（候補メモは「新品と判断できる根拠がないため中古として表示」）。フリマだけONの商品では、振り分け先が新品／中古どちらでも通知判定（minCandidate）の対象にする。価格推移は新品／中古だけを記録し、旧フリマ区分の列（best_marketplace_*）は互換用に残して新規は null。手入力フォームの区分も新品／中古だけにし、「フリマの出品」チェックで由来を残す。
- **既存データの付け替え（migration 0017）**: condition="marketplace" の findings／offers（入札候補7件を含む）と、is_marketplace=1 で区分不明の findings を、タイトル／メモに新品の根拠（新品・未使用・未開封の表記）があるものは新品、それ以外はすべて中古に付け替えた。旧注記「状態は判別できませんでした（フリマ／オークション区分に表示）」は「新品と判断できる根拠がないため中古として表示」に置換し、注記内の「オークション／フリマ」「フリマ／オークション」表記も「フリマ」に統一した。読み込み側（loadProducts）でも旧区分が残っていれば中古として返す防御を入れた。
- **画面の変更**: 件数表示は「店舗価格 N 件（新品 X／中古 Y）、フリマ出品 Z 件」（Z=0なら省略）。店舗価格リストと候補リストの区分フィルタは新品／中古だけ。最安ボックスは新品／中古だけ（フリマ別枠ボックスは廃止）。切替は「フリマを含める」に改名し、調査対象・フォーム・使い方モーダル等の画面表記も「フリマ」に統一（ヤフオク等の出品元名と入札まわりの表記は不変）。調査結果メッセージの内訳は「新品／中古、うちフリマ出品・入札」に変更（marketplaceFound はフリマ出品の保存件数の意味に変更）。

## タイムゾーン基準を利用者の保持タイムゾーンに統一 (changed 2026-12-12 per user instruction)
- **Verbatim request**: `価格調査スペースのタイムゾーン基準を「Muse が保持するその利用者のタイムゾーン」にそろえる`（ユーザー承認済みの2点を両方実施）
- **サーバー側**: 日次スナップショットの日付境界 `todayKey` の Asia/Tokyo 固定をやめ、スペース内設定 `app_settings`（migration 0018、キー `user_timezone`、IANA名）で決める。設定・変更は新アクション `setUserTimezone`。`listProducts` のレスポンスに有効なタイムゾーン `userTimezone` を含めてクライアントへ渡す。未保存の場合だけフォールバックとして実行環境のタイムゾーンを使う（`environmentTimeZone()`：`Intl.DateTimeFormat().resolvedOptions().timeZone`、取得できない・不正な場合の最終手段としてのみ UTC。2026-12-14 に固定値 `FALLBACK_TIMEZONE = "Asia/Tokyo"` を廃止）。運用では保存値を必ず設定する前提。
- **クライアント側**: `fmtDate` と入札終了日時の入力変換（OfferForm の `toLocalInput`／保存時の ISO 変換）を、サーバーから渡された保存タイムゾーン基準（`Intl.DateTimeFormat` の `timeZone` 指定）に変更。保存タイムゾーンが渡されていない場合だけ端末ローカル時刻にフォールバック。表示形式（M/D HH:mm 等）は変更なし。
