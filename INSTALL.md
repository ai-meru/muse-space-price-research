# 価格調査スペース — インストール手順 (v0.1.0)

作成日: 2026-12-09
package_format: 1
source_space: jia-ge-diao-cha-supesu (価格調査、platformVersion 29, runtime typescript, bun@1.3.10)
機械可読な情報は `manifest.json` を参照。

## このパッケージの特徴
- **シェルスクリプトを一切含まない。** 導入は下記の方法A (ビルダーによるソース取り込み) で行う。
- 利用者データ (登録商品、価格履歴、監視設定) は含まれない。初期状態は空で始まる。
- 実行時スクリーンショット等の生成物 (blobs/) も含まれない。

## 中身
- `manifest.json` — パッケージの版、対象スペース、前提環境、導入方法、除外方針
- `app/` — スペース本体のソース一式 (client/src, server/src, drizzle (マイグレーション17本), space.json, package.json, bun.lock, bunfig.toml, tsconfig.base.json, icon.webp, DATA-PLAN.md, AGENTS.md)
- `SHA256SUMS.txt` — app/ 内全ファイルの SHA-256

## 除外したもの
- `app.db` など (利用者データ)、`blobs/` (実行時生成物)、`node_modules/`、ビルド成果物、`.harness/`・`audits/` (ビルダー内部状態)

## 導入方法 (方法A: ビルダーによるソース取り込み)
1. このリポジトリ (または ZIP) を任意の作業ディレクトリに取得する。
2. `manifest.json` を確認し、SHA256SUMS.txt があるフォルダで `sha256sum -c SHA256SUMS.txt` を実行して照合する。
3. スペース作成ツール (fullstack) で新規スペースを作成し、作成依頼文に次を含める:
   - 取得した `app/` のパスを指定し、そのソースコードを使用して作成すること
   - 新しい実装を生成せず、既存のソースコードをそのまま取り込むこと
   - 変更を許可するのは名称、スラッグ、登録情報、実行環境に必要な設定のみであること
   - クライアント、サーバーアクション、DB スキーマ、マイグレーションの実装は変更しないこと
   - 正規のビルド・登録処理を実施すること
   - 参照できない・許可されない場合は、独自に再実装せず、その制約を報告すること
4. 作成後、client/src、server/src、drizzle を原本と SHA-256 で照合する
   (名称・スラッグ・説明・title・package.json の name 以外の差分は失敗として扱う。
   drizzle/meta/_journal.json の when タイムスタンプ差分は許容)。
5. アクションで動作を確認し、完了時にスペースへのリンク (hatch://s/<slug>) を提示する。

## 補足 (2026-12-09 のローカル導入テストで確認)
- platformVersion は、導入先ランタイムの要件に合わせて自動で更新され得る
  (実測: 29 → 33)。これは許容差分として扱う。
- managedCronJobs の宣言は space.json にそのまま引き継がれた (実測で確認)。
  ただしランタイム管理ジョブとして動くかは導入先での確認が要る。
- DATA-PLAN.md は設計の参照文書であり、導入先スペースにそのまま引き継がれるとは限らない。

## 導入後に確認すること
- **定期チェックのジョブ**: 元スペースは space.json に managedCronJobs
  (price-research-frequent-check、10分間隔) を宣言している。取り込みで引き継がれたかを
  確認し、無ければ別途再登録が必要である。
- **調査能力の前提**: 価格・入荷のチェックは、導入先 Muse 環境の Web 調査能力を使う。
  環境によって挙動が変わり得る。

## 制約
- 依存 `@hatch/space-sdk` は Muse 環境内の絶対パスを前提とする。
- platformVersion 29 が前提 (検証用アプリの 33 とは異なる)。配布先の版が異なる場合は要再検証。
- 既存データの移行 (Update) や巻き戻し (Rollback) は対象外。
