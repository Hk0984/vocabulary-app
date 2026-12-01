# C-4 iPhone用の所有者限定HTTPSプレビュー

> 以前の隔離試験の参考資料。今回のPhase 2・4・5は、モック・エミュレータを再利用し、個別承認後の本番で限定検証する。 [現行の導入方針](HISTORY_FLOW_V2_ROLLOUT.md)

## 配信先の比較

| 構成 | 条件・費用 | 検証状況 |
| --- | --- | --- |
| Codex Cloud HTTP Preview | プラットフォームが所有者だけに開ける別オリジンのHTTPS URLを発行し、iPhone Safariでそのアクセス制御を通過できる場合。転送先はアプリの1ポートだけ。 | ポート3000のURLがあり、未認証は401。静的確認版の配信事績がある。現行の履歴ゲートウェイはCloudのポータルで稼働していない。 |
| 所有者のWindows PCとiPhoneでTailscale Serve | 両方を所有者のtailnetに参加させ、プレビューのHTTPSへの権限を所有者だけに与える。Personalの無償枠は個人・非商用利用で条件を満たす場合のみ。ホストは稼働中に限り利用可能。 | 起動・停止手順あり。Windows実機とtailnetの実接続は未検証。 |
| 所有者のMac／PCと同じLAN内のHTTPS | ホストとiPhoneを同一の信頼済みLANへ接続し、ホストのファイアウォールで試験端末に限定する。使用するホスト名の証明書を用意し、私設CAならiPhoneでその証明書を明示的に信頼する。サービス契約は不要。 | ローカルLANの代替。証明書の配布・撤去とネットワーク設定を所有者が管理する。実環境は未確認。 |

Tailscaleを使う場合は所有者のアカウントで両端末を登録し、ポリシーで所有者から試験ホストのHTTPSポートへのアクセスだけを許可する。ホスト名が証明書透明性ログに残るため、ホスト名に氏名・学校名などを含めない。履歴ゲートウェイの接続と確認後に、同じホストの `127.0.0.1:3000` へServeで転送する。Funnel・共有ノード・ルーターのポート転送は使用しない。別アカウントとtailnet外から到達できないことを確認してからSafariで開く。 [料金](https://tailscale.com/pricing)・[Serve](https://tailscale.com/docs/features/tailscale-serve)・[アクセス制御](https://tailscale.com/docs/solutions/host-private-server-docker)・[証明書](https://tailscale.com/docs/how-to/set-up-https-certificates)・[Funnel](https://tailscale.com/docs/features/tailscale-funnel)

LAN構成を使う場合は、試験用に作成した証明書だけを信頼し、確認後にiPhoneの設定から削除する。LAN用のHTTPS終端にもアプリの所有者認証を適用する。 [iPhoneの証明書の信頼設定](https://support.apple.com/en-us/102390)

## WindowsとiPhoneでの起動

1. **Tailscaleの準備。** 自宅Windows PCとiPhoneを同じ所有者のtailnetに登録する。PC・iPhoneをユーザー所有の端末として登録し、タグ付き端末や共有ノードを使わない。管理画面でMagicDNSとHTTPS証明書を有効にし、所有者から試験PCの443だけを許可する。既定の全許可ルールが残っていないか、既存ルールの適用範囲を確認する。Funnelの公開設定、ルーターの転送、エミュレータのポート許可は設定しない。 [Windowsへの導入](https://tailscale.com/docs/install/windows)・[Serveの設定](https://tailscale.com/docs/features/tailscale-serve)
2. **Windowsの準備。** 専用チェックアウトで作業ブランチを開く。Node.js 24.12以上、Java 21以上、PowerShell 7.2以上、Tailscaleを用意し、初回だけ `npm.cmd ci`。管理者PowerShellを開き、下の例の識別子を置き換えたUTF-8 JSONをリポジトリ外に保存する。 `origin` は `tailscale status --json` の `Self.DNSName` の末尾の点を外した値に `https://` を付ける。 `owner` は同じ出力で `Self.UserID` に対応する `User` の `LoginName`。 `productionOrigins` は実際に使う既知の本番オリジンをすべて記入する。
3. **照合と起動。** 下の2コマンドを順に実行する。検査はDNS名、ユーザー、管理済み本番オリジンとの重複、既存Serve／Funnelルート・使用ポートを確認する。起動時だけ、プレビュー専用の16〜128文字のパスフレーズを非表示入力する。iPhoneのテスト版の長文履歴に同じフレーズを入力する。プロファイルやチャットには書かない。アプリは接続が確認できてからServeをフォアグラウンドで起動する。表示された別オリジンを所有者のiPhoneのSafariで開く。 [起動スクリプト](../scripts/start-history-flow-preview.ps1)

```json
{
  "origin": "https://preview-pc.example-tailnet.ts.net",
  "owner": "owner@example.test",
  "productionOrigins": ["https://hk0984.github.io"]
}
```

```powershell
.\scripts\start-history-flow-preview.ps1 -Profile C:\path\c4-preview.json -CheckOnly
.\scripts\start-history-flow-preview.ps1 -Profile C:\path\c4-preview.json
```

## 停止と撤去

同じWindowsユーザーで別のPowerShellを開き、`.\scripts\stop-history-flow-preview.ps1` を実行する。親がServeを停止し、エミュレータとWeb資産を閉じる。起動したターミナルでCtrl+Cでも停止できる。 `tailscale serve status` で試験ルートが消え、iPhoneから接続できないことを確認する。異常終了後にルートが残っている場合は、先に `tailscale serve status` で該当する443のルートが `http://127.0.0.1:3000` の試験用だけだと確認し、`tailscale serve --https=443 off` を使う。他の経路がある場合は一括削除しない。起動プロセスと専用エミュレータが残っていないことを確認してから、残った `%LOCALAPPDATA%\VocabularyApp\C4Preview` を取り除く。iPhoneのホーム画面から試験PWAを削除し、Safariで試験オリジンのサイトデータを消去する。専用端末・許可ルールを作成した場合は試験終了後に解除する。 [停止スクリプト](../scripts/stop-history-flow-preview.ps1)・[Serveの停止](https://tailscale.com/docs/reference/tailscale-cli/serve)

### 履歴と試験セッション

履歴はプレビュー起動中の専用エミュレータにだけ保存される。SafariやPWAの再起動後もゲートウェイとエミュレータが動作中なら同じ試験アカウントを利用できる。アプリCookieは8時間で失効し、ゲートウェイ停止時に全セッションが失効する。エミュレータ停止時にサーバー側の履歴が消える。ブラウザーの未同期データも撤去する場合は、試験オリジンのサイトデータを消去する。

## テスト履歴への接続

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
3. **CSPとリクエスト。** `connect-src 'self'`、`frame-ancestors 'none'`、`base-uri 'none'`、`form-action 'none'` を配信ヘッダーで設定する。ログイン操作は同一オリジンAPIへの送信で行う。必要なアプリ資産の `script-src` を明示する。変更系は既知のHTTPSオリジンとJSONの型・サイズを検査し、CORSを許可しない。履歴APIと認証は `Cache-Control: private, no-store` とし、Service Workerのキャッシュ対象を版管理された静的資産に絞る。
4. **接続先の固定。** プレビューではテスト設定だけをバンドルし、ブラウザーからFirebase・Sheets・CDNへの通信をCSPで止める。ゲートウェイは固定のループバック先のみを使い、稼働機のネットワーク制御でも本番Firebase・Sheetsへの送信を止める。クライアントが指定したURLへの転送は設けない。Auth・Firestore・ハブ・UIなどのエミュレータポートはHTTPS終端とネットワークに公開しない。教材を更新する場合は検証済みの静的資産だけを持ち込み、テストBotと接続権限を共有しない。
5. **リリースと停止。** 別オリジンと独立したService Workerの範囲を使い、試験版であることを表示する。許可した端末でビルドIDとハッシュを照合する。停止時はHTTPS転送とゲートウェイを停止し、セッションを失効させ、必要に応じてテスト履歴、端末のサイトデータとPWAを消去する。

ゲートウェイはServeが設定する所有者のIDを全ルートで照合する。Serveが発行する認証ヘッダーを信頼するため、ゲートウェイは同一PCのループバックだけで待ち受ける。Safariは長文履歴だけに同一オリジンAPIを利用し、通常教材は合成データを使う。既存のSDK直結デモも引き続き `127.0.0.1` 専用。 [ServeのIDヘッダー](https://tailscale.com/docs/features/tailscale-serve#identity-headers)

## 検証済みの範囲と公開判定

ローカルのHTTPS試験はOpenSSLの使い捨て証明書をChromiumにピン留めし、実際のプレビューとゲートウェイに接続する。所有者ログイン・ログアウト、Cookieのフラグ、CSP、別オリジン拒否、管理ルートの拒否、デモRulesでの履歴保存、弱点分析と優先復習、消去を確認する。オフラインでの採点を再読み込み後に再送し、保存応答が消失しても試行IDで確認する。Serve側のID伝達はループバックで模擬検証する。

```sh
npm run test:history:browser
```

Windowsのスクリプト構文はPowerShellで検査した。CloudのHTTPSポータルが返す401は外側の未認証拒否だけを示す。現行ゲートウェイはServeの所有者IDを検証するため、外部履歴試験には所有者側で起動したServe経路を使う。Windows上の起動・撤去、実tailnetでの許可／不許可端末、iPhone Safari／PWAは未検証。実機ではオリジン、ビルドID、拒否した端末、保存と再起動後の取得を記録する。 [検証結果](ai-handoff/STATUS.md)・[実機チェックリスト](ai-handoff/IPHONE-CHECKLIST.md)
