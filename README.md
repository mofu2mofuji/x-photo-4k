# X Photo 4K

X（旧Twitter）の写真を **4K高画質**、動画・GIFを **最高画質** で保存するWebアプリです。

- **4K以上の写真**（長辺3840px以上）→ 元画像（`name=orig`）をそのまま無劣化で保存
- **4K未満の写真** → AI超解像（Real-ESRGAN）で **長辺3840px** にアップスケールして保存
- **動画・GIF** → X が配信している中で最もビットレートの高い MP4 をそのまま保存（アップスケールはしません）
- 操作は **ツイートのURLを貼るだけ**（貼り付けた瞬間に自動で処理が始まります）

## 使い方

1. X でツイートの「共有」→「リンクをコピー」
2. アプリの入力欄に貼り付け（または「貼り付け」ボタン）
3. 自動で処理 → PCは自動ダウンロード、スマホは「写真に保存」ボタンで写真アプリへ

そのほか:
- `…/status/123/photo/2`・`…/video/1` のURLならその1つだけを保存
- 写真と動画が混在するツイートも、まとめて処理できます（「すべて保存」ボタン）
- iPhone で動画を保存するときは「写真に保存」→ 共有シートの「ビデオを保存」
- 「端末の画像を4K化」から手持ちの画像も4K化できます（ドラッグ＆ドロップ可）
- 保存形式は PNG（最高画質・既定）/ JPEG（軽量・品質97%）を切り替え可能
- Android はホーム画面に追加すると、X アプリの「共有」から直接このアプリに送れます

## 仕組み

| 処理 | 内容 |
| --- | --- |
| ツイート情報 | [FxTwitter API](https://github.com/FixTweet/FxTwitter)（予備: vxTwitter API） |
| 元画像 | `https://pbs.twimg.com/media/<id>?format=<ext>&name=orig` |
| 動画・GIF | `video.twimg.com` の MP4 バリアントのうち最高ビットレートのもの（HLS のみの動画は非対応） |
| AI超解像 | Real-ESRGAN `realesr-general-x4v3`（ノイズ除去強度0.5で `wdn` モデルとブレンド）を ONNX 化し、[onnxruntime-web](https://onnxruntime.ai/) で端末内実行 |
| 実行環境 | WebGPU（GPU）優先、使えない場合は WebAssembly（マルチスレッド）|

- 画像は 320px のタイルに分割（24px の重なり付き）して 4 倍に拡大し、各タイルを最終解像度へ直接リサンプリングして合成します。継ぎ目が出ず、メモリ使用量も一定（iPhone の Canvas 上限内）です。
- 4倍を超える拡大が必要な小さな画像（長辺960px未満）は、AIで4倍にした後に高品質補間で目標サイズまで拡大します。
- GitHub Pages は COOP/COEP ヘッダーを設定できないため、`sw.js`（Service Worker）がヘッダーを付与してマルチスレッド処理を有効にしています。

## ファイル構成

```
index.html            画面
style.css             デザイン
app.js                ツイート取得・判定・保存
worker.js             AI超解像（Web Worker）
sw.js                 オフラインキャッシュ + COOP/COEP 付与
models/realesr-general-x4v3-dn05.onnx   AIモデル（4.9MB）
manifest.webmanifest  PWA設定（共有メニュー対応）
```

## ローカルで動かす

```bash
python3 -m http.server 8080
# → http://localhost:8080/
```

## 公開（GitHub Pages）

`.github/workflows/pages.yml` が `main` への push ごとに GitHub Pages へ配置します。
アプリはリポジトリシークレット `SITE_PATH` で指定した**秘密のフォルダ**の下に置かれ、サイトのトップは 404 になります（検索エンジンにも載らない設定）。
フォルダ名を変えたい（URLを作り直したい）ときは、`SITE_PATH` を新しい値に更新してワークフローを再実行してください。

## 注意

- 鍵アカウント・削除済みのツイートは取得できません。
- 保存した画像は著作権者の権利を尊重し、私的利用の範囲でご利用ください。
- AIモデル: Real-ESRGAN（BSD-3-Clause, © Xintao Wang）
