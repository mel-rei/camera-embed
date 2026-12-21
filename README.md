# モニタ撮影埋め込み部品・画像認識テストページ

GitHub Pages（静的配信）＋ Google Apps Script（受付）＋ Google Drive（保存）の費用ゼロ構成です。

本番稼働中の構成（2026-12-21 完成版）:

- 配信: https://mel-rei.github.io/camera-embed/ （このリポジトリの GitHub Pages）
- 中継: https://camera-embed-relay.dakutakutakuto.workers.dev （Cloudflare Worker、トークンは中継のシークレット側のみ）
- 保存先: Google Drive の「SC用」フォルダ配下（captures / test-results の日付フォルダ）
- 内カメ撮影は iPhone 16e / Safari で 1080x1920 の到達を確認済み

## 1. ディレクトリ構成

- gas/Code.gs : Google Apps Script 受付コード
- embed/monitor-capture.js : ホストサイトへ1行で差し込む内カメ撮影部品
- test-page/ : 外カメ画像認識＋SC透かし踊り表示テストページ一式
- assets/sc/manifest.json : SC踊り素材の定義ファイル
- worker/ : Cloudflare Worker 中継（トークンをクライアントに持たせない構成用）

## 2. Apps Script 受付の構築手順

1. Google Apps Script（https://script.google.com/）で新規プロジェクトを作成し、gas/Code.gs の内容を貼り付けて保存します。
2. 左メニューの「プロジェクトの設定」を開き、「スクリプト プロパティ」に以下を登録します。
   - ALLOWED_TOKENS : 任意の推測されにくい文字列（16文字以上推奨。複数使う場合はカンマ区切り）
   - RETENTION_DAYS : 7（保持日数。初期値は7日）
3. 左メニューの「トリガー」を開き、以下を追加します。
   - 実行する関数: cleanupOldFiles
   - イベントのソース: 時間主導型
   - 時間ベースのトリガーのタイプ: 日付ベースのタイマー
   - 時刻: 午前3時〜4時
4. 右上の「デプロイ」から「新しいデプロイ」を選び、種類を「ウェブアプリ」にします。
   - 次のユーザーとして実行: 自分
   - アクセスできるユーザー: 全員
5. 発行されたウェブアプリURL（https://script.google.com/macros/s/.../exec）を控えます。
6. Drive のマイドライブ直下に「SC用」フォルダが自動作成され、配下に captures/YYYY-MM-DD/ と test-results/YYYY-MM-DD/ が生成されます。

## 3. GitHub Pages への配置手順

1. 公開リポジトリを作成し、embed/、test-page/、assets/、README.md をコミットします。
   注意: トークンと Apps Script URL は絶対にリポジトリへ書き込まないでください。
2. リポジトリの Settings -> Pages で、対象ブランチとルートフォルダを選択して公開します。
3. 公開URL例:
   - 埋め込み部品: https://ユーザー名.github.io/リポジトリ名/embed/monitor-capture.js
   - テストページ: https://ユーザー名.github.io/リポジトリ名/test-page/

## 4. 埋め込み部品の差し込み方

HTTPS で公開されているホスト側サイトの HTML に以下の1行を追加します。

本番（中継経由、トークン不要）の差し込みはこの1行です。そのままコピーして使えます。

```html
<script
  src="https://mel-rei.github.io/camera-embed/embed/monitor-capture.js"
  data-endpoint="https://camera-embed-relay.dakutakutakuto.workers.dev"
  data-device-label="phone-01"
  async
></script>
```

任意の設定（省略時は右の初期値）: data-interval-ms=5000 / data-width=1920 / data-quality=0.85 / data-diff-threshold=0.03 / data-diff-pixel-delta=15 / data-force-send-ms=30000 / data-max-queue=10。中継を使わず受付へ直接送る構成では data-token に ALLOWED_TOKENS の値を追加します（第7節参照）。

動作仕様:

* ページを開くと自動で内カメを起動し、画面表示を変えずに5秒間隔で撮影します。
* 画面に変化があったフレームのみ送信し、変化が無い場合も30秒に1回は生存確認として送信します。
* タブを裏に回して1分経過するとカメラを切断し、表に戻ると再開します。ページを閉じると終了します。
* 認証エラー（AUTH_FAILED）時は自動停止します。

## 5. テストページの使い方

1. ブラウザで https://ユーザー名.github.io/リポジトリ名/test-page/ を開きます。
2. 初回のみ「保存先設定（Apps Script 受付）」を開き、受付URLとトークンを入力して「設定を保存」を押します（端末の localStorage に保存されます）。
URLフラグメントで渡すことも可能です:
https://ユーザー名.github.io/リポジトリ名/test-page/#endpoint=URL&token=トークン&label=phone-01
読み込み直後にアドレスバーからフラグメントは自動消去されます。
3. 外カメで対象を写し、「撮影して認識」を押すとブラウザ内で5分類を判定し、静止画の上に背景色・文字ラベル・SC透かし踊りを重ねて表示します。同時に Drive へ .jpg と .json を対で保存します。

## 6. 仮素材と本素材への差し替え方法

初期状態では assets/sc/manifest.json の frames が空になっており、test-page/src/sc-player.js 内の仮素材レンダラー（512x512 透過Canvasに分類色の人型シルエットと5種の動きを描画）が自動動作します。

本素材へ差し替える手順:

1. 512x512 ピクセルの背景透過連番画像（WebP 推奨、または PNG）を 1分類あたり 8〜16枚 用意し、assets/sc/production/person/01.webp のように配置します。
2. assets/sc/manifest.json の対象分類の frames 配列に相対パスを列挙します。
例: "frames": ["production/person/01.webp", "production/person/02.webp"]
3. 透過動画（Chrome系向け WebM VP9+Alpha、Safari向け MOV HEVC+Alpha）を併用したい場合は、同じ分類の video.webm と video.mov に相対パスを指定します。非対応端末では自動で frames の連番画像へフォールバックします。


## 7. 中継（Cloudflare Worker）経由の構成

クライアントにトークンを入力させたくない場合は、受付の前に Cloudflare Worker
中継（worker/）を置けます。

- クライアントの設定は中継の URL だけです。
  - テストページ: 受付URL欄に中継 URL を入力し、トークン欄は空のままにします。
  - 埋め込み部品: data-endpoint に中継 URL を指定し、data-token は省略します。
- トークンは中継のシークレット（SHARED_TOKEN）と Apps Script のスクリプト
  プロパティ（ALLOWED_TOKENS）にだけ存在し、リポジトリやページには現れません。
- 中継はクライアントの payload の token を上書きしてから受付へ転送し、受付の
  JSON 応答をそのまま返します。デプロイ手順は worker/README-worker.md を
  参照してください。
- 中継を使わない直接構成も従来どおり使えます（その場合はクライアント側で
  トークンの入力が必要です）。
