# C-4 iPhone用の所有者限定HTTPSプレビュー

## 配信先の比較

| 構成 | 条件・費用 | 検証状況 |
| --- | --- | --- |
| Codex Cloud HTTP Preview | プラットフォームが所有者だけに開ける別オリジンのHTTPS URLを発行し、iPhone Safariでそのアクセス制御を通過できる場合。転送先はアプリの1ポートだけ。 | ポート3000は登録済み。HTTPS URLと所有者制御を確認できず、外部公開なし。 |
| 所有者のMac／PCとiPhoneでTailscale Serve | 両方を所有者のtailnetに参加させ、プレビュー用ポートへの権限を所有者だけに与える。Personalの無償枠は個人・非商用利用で条件を満たす場合のみ。ホストは稼働中に限り利用可能。 | Cloud外の第一候補。tailnet、配信先、端末の接続は未確認。 |
| 所有者のMac／PCと同じLAN内のHTTPS | ホストとiPhoneを同一の信頼済みLANへ接続し、ホストのファイアウォールで試験端末に限定する。使用するホスト名の証明書を用意し、私設CAならiPhoneでその証明書を明示的に信頼する。サービス契約は不要。 | ローカルLANの代替。証明書の配布・撤去とネットワーク設定を所有者が管理する。実環境は未確認。 |

Tailscaleを使う場合は所有者のアカウントで両端末を登録し、ポリシーで所有者から試験ホストのHTTPSポートへのアクセスだけを許可する。ホスト名が証明書透明性ログに残るため、ホスト名に氏名・学校名などを含めない。履歴ゲートウェイの接続と確認後に、同じホストの `127.0.0.1:3000` へServeで転送する。Funnel・共有ノード・ルーターのポート転送は使用しない。別アカウントとtailnet外から到達できないことを確認してからSafariで開く。 [料金](https://tailscale.com/pricing)・[Serve](https://tailscale.com/docs/features/tailscale-serve)・[アクセス制御](https://tailscale.com/docs/solutions/host-private-server-docker)・[証明書](https://tailscale.com/docs/how-to/set-up-https-certificates)・[Funnel](https://tailscale.com/docs/features/tailscale-funnel)

LAN構成を使う場合は、試験用に作成した証明書だけを信頼し、確認後にiPhoneの設定から削除する。LAN用のHTTPS終端にもアプリの所有者認証を適用する。 [iPhoneの証明書の信頼設定](https://support.apple.com/en-us/102390)

## テスト履歴への接続設計

```text
iPhone Safari / ホーム画面PWA
   │ 所有者限定HTTPS、固定オリジン
   ▼
HTTPS終端 → 127.0.0.1:3000 の静的資産と履歴ゲートウェイ
   │ サーバー側のテスト専用Authセッション（固定UID）
   ├── Auth Emulator        127.0.0.1:19099
   └── Firestore Emulator   127.0.0.1:18080   demo-vocab-app-security
```

1. **認証とUID。** HTTPS終端のアクセス制御に加え、プレビューでは登録した所有者だけに短命のセッションを発行する。Cookieは `__Host-`、`HttpOnly`、`Secure`、`SameSite=Strict`、`Path=/` とし失効・ログアウトを扱う。クラウドのアクセス制御が信頼できる所有者IDをアプリに渡せない場合は、ゲートウェイで所有者を再認証する。認証済みセッションにテストUIDを対応付け、匿名アクセスとクライアントからのUID・プロジェクト・接続先の指定を拒否する。
2. **保存とRules。** 採点確定・再送時はセッションが選んだUIDの試行だけに対し、サーバー側でFirebaseのクライアントSDKとデモRulesを使う。Firestore Admin SDKは使用しない。許可する操作は試行登録、IDでの保存結果確認、件数を制限した履歴取得、明示的な履歴消去に限定する。消去は既存の世代管理を使う。結果不明時は試行IDで確認し、同じ採点メタデータの重複とID衝突を区別する。生答案は送らず、本文・認証トークンをログに含めない。
3. **CSPとリクエスト。** `connect-src 'self'`、`frame-ancestors 'none'`、`base-uri 'none'`、`form-action 'self'` を配信ヘッダーで設定する。必要なアプリ資産の `script-src` を明示する。変更系は既知のHTTPSオリジンとJSONの型・サイズを検査し、CORSを許可しない。履歴APIと認証は `Cache-Control: private, no-store` とし、Service Workerのキャッシュ対象を版管理された静的資産に絞る。
4. **接続先の固定。** プレビューではテスト設定だけをバンドルし、ブラウザーからFirebase・Sheets・CDNへの通信をCSPで止める。ゲートウェイは固定のループバック先のみを使い、稼働機のネットワーク制御でも本番Firebase・Sheetsへの送信を止める。クライアントが指定したURLへの転送は設けない。Auth・Firestore・ハブ・UIなどのエミュレータポートはHTTPS終端とネットワークに公開しない。教材を更新する場合は検証済みの静的資産だけを持ち込み、テストBotと接続権限を共有しない。
5. **リリースと停止。** 別オリジンと独立したService Workerの範囲を使い、試験版であることを表示する。許可した端末でビルドIDとハッシュを照合する。停止時はHTTPS転送とゲートウェイを停止し、セッションを失効させ、必要に応じてテスト履歴、端末のサイトデータとPWAを消去する。

現在の履歴付きビルドは、ブラウザーのホストが `127.0.0.1` のときだけ固定のループバックに接続できる。外部オリジンでは、上記の同一オリジンAPIを使う履歴アダプターと所有者セッションの発行が必要。管理ポートを転送したり、現行ビルドのホスト制約を緩和したりして代用しない。

## 検証済みの範囲と公開判定

ローカルのHTTPS試験はOpenSSLの使い捨て証明書とテスト用の事前発行セッションを用いた。TLS検証、Cookie認証、別オリジンの変更拒否、CSPヘッダー、キャッシュ禁止、管理・汎用接続ルートの拒否、実エミュレータのデモRulesでの保存、別UIDによる分離、生答案・未知フィールド・重複書込み拒否を確認した。試験コードは配信資産に含まれない。 [HTTPS境界試験](../tests/history-flow-v2-https-boundary.test.mjs)

```sh
npx firebase emulators:exec --config firebase.history-demo.json --project demo-vocab-app-security --only firestore,auth 'node --test tests/history-flow-v2-https-boundary.test.mjs'
```

ローカル履歴デモの隔離Chromiumでは、ブラウザーから固定ループバックだけへの接続、採点・通信障害・再読み込み・再送・重複防止・弱点分析・消去を確認した。HTTPS試験のプロトタイプはアプリ用の履歴アダプター、実際の所有者ログイン、履歴の再送・消去APIを提供しない。これらの接続と、許可／不許可端末からのアクセス、本番向けネットワーク要求ゼロ、iPhone Safari／PWAでの保存と再起動後の保持を確認してから、実機試験の開始を記録する。 [検証結果](ai-handoff/STATUS.md)・[実機チェックリスト](ai-handoff/IPHONE-CHECKLIST.md)
