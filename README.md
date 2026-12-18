# 京都教育大学附属高等学校 WebAR校内マップ

学校パンフレットを画像マーカーとして認識し、3D校内マップを立体表示する GitHub Pages 向け WebAR アプリです（MindAR + Three.js）。

## ファイル構成

```
kue_webar/
├── index.html          # スタート画面・下部オーバーレイUI
├── style.css           # スマホ最適化スタイル
├── app.js              # MindAR画像認識・GLB表示・階数切替・教室名ラベル・サイズ変更
├── kue_school_map.glb  # 3D校内モデル（3Dマップから書き出し）
├── rooms.json          # 教室名・階数・3D座標データ
└── targets.mind        # 学校パンフレットから生成するマーカーデータ（※要作成）
```

## `targets.mind` の作成手順

1. MindAR 公式イメージターゲットコンパイラを開きます：
   https://hiukim.github.io/mind-ar-js-doc/tools/compile
2. マーカーにしたい**学校パンフレットの表紙（または見開き）の高解像度画像（JPG / PNG）**をアップロードし、`Start` を押します。
3. 完了後、`Download compiled` を押して `targets.mind` をダウンロードします。
4. ダウンロードした `targets.mind` をこのフォルダ（`index.html` と同じ階層）に配置します。

## GitHub Pages での公開手順

1. GitHub で新しいリポジトリを作成し、このフォルダ内のファイル一式（`targets.mind` を含む）をアップロード（push）します。
2. リポジトリの **Settings → Pages** を開き、Source を `Deploy from a branch`、Branch を `main`（`/ (root)`）に設定して保存します。
3. 数分後に発行される `https://<ユーザー名>.github.io/<リポジトリ名>/` をスマートフォンのブラウザ（Safari / Chrome）で開きます。

> ※ WebAR（カメラ機能）は HTTPS 環境でのみ動作します。GitHub Pages は標準で HTTPS に対応しています。
