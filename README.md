# Direct PDF Editor

アップロード不要・ローカル完結で動作する PDF 直接編集 Chrome 拡張機能（Manifest V3）です。

## 主な機能
- PDF 内の既存テキストの消去・書き換え・追記
- 電子印鑑の押印
- ページの整理・編集
- すべてブラウザ上のローカル処理で完結（外部サーバーへのアップロード不要）

## 構成
- `manifest.json` — Chrome 拡張機能マニフェスト（MV3）
- `background/` — Service Worker
- `editor/` — PDF エディタ UI・編集ロジック
- `assets/` / `icons/` — アセット・アイコン
- `scripts/` — 補助スクリプト
