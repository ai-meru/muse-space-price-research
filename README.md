# muse-space-price-research

Muse スペース「価格調査」の配布用リポジトリ。

登録した商品の価格・入荷を定期的にチェックし、価格履歴と比較して通知するスペースの
ソースコード一式を、再生成なしでそのままインストールできる構成で置いている。

## インストール

Muse に、このリポジトリの URL を渡して「このスペースをインストールして」と依頼する。
手順の正本は [INSTALL.md](INSTALL.md)、機械可読な情報は [manifest.json](manifest.json)。

- シェルスクリプトは含まれない (導入は Muse のビルダーによるソース取り込みで行う)
- 利用者データは含まれない (初期状態は空)
- 導入後に定期チェックジョブの引き継ぎ確認が必要 (詳細は INSTALL.md)

## 構成

- `app/` — スペース本体のソース (client / server / drizzle)
- `manifest.json` — パッケージ情報 (package_format 1, version 0.1.0)
- `INSTALL.md` — 導入手順
- `SHA256SUMS.txt` — app/ 内全ファイルの SHA-256

## 前提

- Muse 環境 (platformVersion 29 で作成されたソース。版が異なる環境では要再検証)
- bun 1.3.10
