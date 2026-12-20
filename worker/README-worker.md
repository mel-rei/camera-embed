# camera-embed-relay（Cloudflare Worker 中継）

GitHub Pages 上のクライアント（テストページ／埋め込み部品）から、トークンなしで
Apps Script 受付へ送信できるようにするための中継です。

- クライアントはこの Worker の URL だけを設定します。トークンは送りません。
- Worker がサーバー側のシークレット（SHARED_TOKEN）を payload の token に
  上書きしてから、Apps Script 受付（RECEIVER_URL）へ転送します。
- 受付の JSON 応答（ok / code）はそのままクライアントへ返します。
- トークンは Worker のシークレットと Apps Script のスクリプトプロパティ
  （ALLOWED_TOKENS）にだけ存在します。リポジトリには書きません。

## デプロイ手順（Cloudflare ダッシュボード）

1. Cloudflare に無料アカウントでサインアップし、Workers & Pages を開きます。
2. 「Create Worker」で Worker を作成し、名前を camera-embed-relay にします。
3. Worker のコード編集画面で worker.js の内容を貼り付けて保存します
   （wrangler を使う場合はこのフォルダで `wrangler deploy` でも可）。
4. Worker の Settings > Variables and Secrets で以下を設定します。
   - SHARED_TOKEN : Secret として、Apps Script 側 ALLOWED_TOKENS と同じ値
   - RECEIVER_URL : テキスト変数として、Apps Script ウェブアプリ URL
   - （任意）ALLOWED_ORIGINS : CORS 許可オリジン。未設定時は
     https://mel-rei.github.io のみ許可
5. Deploy して、発行された workers.dev の URL
   （例: https://camera-embed-relay.<account>.workers.dev）を控えます。
6. クライアント側の設定を受付 URL からこの Worker の URL へ切り替えます。
   - テストページ: 受付URL欄に Worker の URL を入れ、トークン欄は空のまま
   - 埋め込み部品: data-endpoint に Worker の URL を指定し、data-token は省略

## 仕様メモ

- POST 以外は { ok:false, code:"METHOD_NOT_ALLOWED" } で拒否します。
- 本文の上限は 8 MB です（受付側にも 4,000,000 文字の上限があり、
  そちらも PAYLOAD_TOO_LARGE を返します）。
- CORS は ALLOWED_ORIGINS（既定: https://mel-rei.github.io）だけを許可し、
  OPTIONS プリフライトにも応答します。埋め込み部品を別サイトに置く場合は
  そのオリジンを ALLOWED_ORIGINS に追加してください。
- ペイロード内容とトークンはログに残しません。
