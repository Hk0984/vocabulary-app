# C-4 テスト環境の導入

> 以前の隔離試験の参考資料。今回のPhase 2・4・5は、モック・エミュレータを再利用し、個別承認後の本番で限定検証する。 [現行の導入方針](HISTORY_FLOW_V2_ROLLOUT.md)

2026-11-30 JST、利用者はテスト専用Sheetsの読み書き、テスト専用Discord Bot、隔離HTTPSプレビュー、Firestoreデモでの保存・Rules検証を承認した。本番への書込み、mainへのマージ、本番配信は引き続き承認範囲外。

## 確認できた接続先

| 対象 | 状況 |
| --- | --- |
| Firestore・Auth | `demo-vocab-app-security`。専用の `firebase.history-demo.json` で `127.0.0.1:18080` と `127.0.0.1:19099` に固定。 |
| Sheets・Discord | テスト専用の管理・公開Sheets、BotアプリIDとサーバーID、およびテスト専用の接続設定の確認待ち。Cloudから実接続は未実施。 |
| iPhone用HTTPS | Cloudのポート3000に所有者限定の静的UI確認版を用意。外部の未認証アクセスは401。履歴付きは固定ループバックでChromiumと検証。外部認証付きの履歴保存はWindows／Tailscale手順で実機確認する。 |

実接続の前に、管理・公開Sheet ID、DiscordのアプリとサーバーID、Firebaseプロジェクト、プレビューのHTTPSオリジンを、運用担当者が把握している本番ID一覧と比較する。資格情報を含まないローカルJSONを `python scripts/check-history-flow-v2-test.py <profile.json>` に渡す。入力の構造と例は [テスト](../bot/tests/test_history_flow_test_preflight.py) を参照。ツールは入力されたIDの分離だけを確認する。実際の接続設定とIDの一致、対象アカウントの権限、テスト用BotのアプリID・許可サーバー、Sheetsの共有範囲は、資格を持つ運用担当者が接続前に確認する。判明しない場合は接続を止める。

## 利用者が用意するもの

既に隔離済みのテストBot・Googleサービスアカウント・一問一答テスト用の管理／公開Sheetsがあれば再利用できる。テストBotはテストサーバーだけに所属し、サービスアカウントには本番ファイルやフォルダーの権限がなく、実行環境は本番設定を継承しないことを確認する。

1. **管理用と公開用の長文スプレッドシートを1冊ずつ作成する。** 共有は「制限付き」のまま、テスト用サービスアカウントだけに必要な編集権限を付ける。テスト用Google CloudプロジェクトでSheets APIを有効にする。各ファイルに対応するタブを1つ作り、行数を2,001行以上にする。A1:F1に以下のタブ区切り1行を貼り付ける。公開タブはBot上の配信用区分であり、リンク共有を有効にする必要はない。 [Google Sheets API](https://developers.google.com/workspace/sheets/api/quickstart/python)

   | ファイル | タブ | テストBotの設定キー |
   | --- | --- | --- |
   | 長文の管理用 | `history_flow_v2_admin` | `FLOW_V2_ADMIN_SPREADSHEET_ID` |
   | 長文の公開用 | `history_flow_v2_public` | `FLOW_V2_PUBLIC_SPREADSHEET_ID` |

   ```tsv
   id	revision	chunk_index	chunk_count	sha256	record_json
   ```

2. **テストDiscordサーバーにテスト専用アプリを入れる。** 既存の隔離アプリがなければDeveloper Portalでアプリを作成し、Guild Installで `bot` と `applications.commands` を選ぶ。テストサーバー内の閲覧・応答に必要な権限を付け、Administrator権限は付けない。アプリID、テストサーバーID、教材管理者として許可するテストユーザーIDを控える。 [Discord Developer Quick Start](https://discord.com/developers/docs/quick-start/getting-started)
3. **接続をテスト実行機に設定する。** 確認の共有には長文SheetsのURLとDiscordアプリ・サーバーIDだけで足りる。トークンはテスト実行機の保護された秘密設定から `DISCORD_BOT_TOKEN` に注入する。既存Botが必要とするGoogle認証ファイルは、その実行機のリポジトリ外のアクセス制限された場所に置き、`GOOGLE_SERVICE_ACCOUNT_FILE` には絶対パスだけを設定する。チャット、GitHub、Cloudログに秘密値やファイル内容を置かない。テスト側の安全な注入経路がない場合は、利用者が管理する実行機で進める。
4. **実機用配信先を選ぶ。** Cloudの所有者限定URLを確認できない場合は、利用者が管理する自宅Windows PCとiPhoneをTailscale Serveでつなぐ。下のBot用接続照合には、実際の試験プロファイルで確定したHTTPSオリジンを使用する。 [HTTPS構成と起動・停止](HISTORY_FLOW_V2_HTTPS_PREVIEW.md)

## 運用担当者の接続前チェック

- 既存Botには一問一答のテスト管理・公開先も必要。既に隔離済みの2冊を `GOOGLE_SHEETS_SPREADSHEET_ID`・`PUBLIC_QUESTIONS_SPREADSHEET_ID` で再利用できる。まだなければ空のテストブックに既存スキーマの見出しを置き、関連IDを検証する段階で承認済みの公開列だけを用意する。本番管理データは複製しない。今回の起動シェルでは `HISTORY_ENVIRONMENT*` と旧 `FLOW_*` の設定を解除する。
- テスト専用サーバーを `DISCORD_GUILD_ID`、テストユーザーを `ADMIN_USER_IDS` に設定する。長文の2冊を設定し、`FLOW_V2_ENABLED=1` をこの実行機だけに設定する。専用作業ディレクトリの `local-history/flow-v2/` を使い、単一Botで管理する。
- 正式なHTTPSオリジンと本番インベントリが揃ったら、秘密ファイルの自動読込がないクリーンなチェックアウトと専用シェルで下の2つの検査を実行する。入力JSONの `test.sheets` に長文の管理・公開IDをこの順で指定する。第1コマンドが実効環境の長文2冊、一問一答2冊、DiscordサーバーIDと本番インベントリを照合する。未設定、重複、設定ファイルの自動適用、タブの役割逆転で停止する。
- 構成検査後にDiscord Developer Portalで、秘密設定から注入するトークンが記録したテストアプリに属し、導入先が許可サーバーの1つだけであることを確認する。Google側でも専用アカウントの共有範囲を確認する。これらを確認できた場合に限り、同じシェルで `python bot/history_bot.py` で単一のテストBotを起動する。オフライン検査は資格情報の所有権やリモート権限を読み取らない。

```powershell
python scripts/check-history-flow-v2-test.py C:\path\c4-test-targets.json --bot-env
python bot/history_bot.py --check-config
```

## 実接続試験の順序

1. 校閲済み15題を、単元ごとのJSONにし、`/flow long validate` と `import` で検証・下書き登録する。最新候補では長文CSVをそのまま添付できる。 `list`・`show` で下書きを確認し、公開タブは空のままであることを確認する。
2. 担当者が校閲記録を確認して `review reviewed:true`、`approve`、`publish` を行う。変更ごとに計画を先に表示し、同じ操作者が新しい `plan_hash` と `apply:true` で確定する。非管理者、未承認の公開、重複ID、古いハッシュが拒否されることをテストする。ID・版・ハッシュを記録する。
3. 指定原文を `unpublish` し、参照を保った次版を `edit` して、再確認・再承認・再公開する。復旧は既存の保留ジャーナルの `recover` を使う。途中障害・タイムアウトなど実環境で安全に再現できない条件はモックで確認する。前後の正常なスナップショットをテスト環境内に保管する。
4. 単一テストBotの `/flow long snapshot` で照合済みの公開ファイルを取得する。スナップショットをローカルで引き渡し、配信候補の生成手順で差分と全ハッシュを確認する。iPhone向けは隔離ビルドに限る。試験後はテストBotと配信を停止する。 [長文管理仕様](HISTORY_FLOW_V2_MANAGEMENT.md)・[配信候補の生成](HISTORY_FLOW_V2_RELEASE.md)

## 履歴デモのローカル利用

```sh
node scripts/build-iphone-preview.mjs iphone-review-c4-history-final --history-emulator
npx firebase emulators:start --config firebase.history-demo.json --project demo-vocab-app-security --only firestore,auth
python3 -m http.server 3000 --bind 127.0.0.1 --directory dist/iphone-review-c4-history-final
```

一時ディレクトリ名は未使用のものを選ぶ。Cloud内のブラウザーから `http://127.0.0.1:3000` を開く。世界史の流れの長文設定で「長文履歴・弱点分析（デモ）」を開き、`@example.test` の架空のメールと専用パスワードでデモアカウントを作成できる。承認済みの公開候補15題、関連する公開一問一答、長文採点、保留の同期、分析、優先復習、履歴消去を試せる。既存形式と通常教材の読み込みは隔離プレビューの模擬データを使う。

SDKと履歴接続はこのビルドにのみ含まれる。専用オリジンのCSPを用い、通信先を同一オリジンと固定のループバックポートに制限する。試験ブラウザーはSDKの外部疎通確認も遮断する。履歴付きデモの起動には安全なコンテキストとホスト `127.0.0.1` が必要。CloudのループバックURLをiPhoneから開くことはできない。

アプリの再読み込みと、エミュレータの終了は別。再読み込みでは同じテストUIDの確定済み履歴と未同期の採点メタデータを復元できる。エミュレータの初期構成ではプロセス終了でサーバー側のテストデータは消える。終了するには両コマンドをCtrl+Cで停止し、必要に応じて成果物フォルダとテストブラウザーのサイトデータを削除する。本番で使うパスワードを入力しない。 [iPhone実機チェックリスト](ai-handoff/IPHONE-CHECKLIST.md)

一問一答の内容承認とCSV出力も試す場合は、テスト用2冊を分離プロファイルに設定し、空の承認マニフェストから始める。`test.qa_sheets` に管理・公開IDを順に指定し、`HISTORY_ENVIRONMENT_FILE` と `HISTORY_ENVIRONMENT` を設定する。一問一答の直接接続変数は解除する。旧形式の実接続も行う場合は、旧形式用の2冊を `test.legacy_flow_sheets` と `FLOW_*` に設定する。それぞれの値は事前診断の `--bot-env` で照合する。 [分離プロファイル](HISTORY_REBUILD.md#接続設定の分離)・[手順と制限](HISTORY_FLOW_OPERATIONS.md)
