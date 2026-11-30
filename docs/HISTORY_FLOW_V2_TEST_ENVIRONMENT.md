# C-4 テスト環境の導入

2026-11-30 JST、利用者はテスト専用Sheetsの読み書き、テスト専用Discord Bot、隔離HTTPSプレビュー、Firestoreデモでの保存・Rules検証を承認した。本番への書込み、mainへのマージ、本番配信は引き続き承認範囲外。

## 確認できた接続先

| 対象 | 状況 |
| --- | --- |
| Firestore・Auth | `demo-vocab-app-security`。専用の `firebase.history-demo.json` で `127.0.0.1:18080` と `127.0.0.1:19099` に固定。 |
| Sheets・Discord | テスト専用の管理・公開Sheets、BotアプリIDとサーバーID、およびテスト専用の接続設定の確認待ち。Cloudから実接続は未実施。 |
| iPhone用HTTPS | Cloudのポート3000は登録済み。所有者限定のHTTPS URLと接続できるテストバックエンドは確認できず、公開URLなし。CloudのループバックでChromiumと検証した。 |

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
4. **実機用配信先を選ぶ。** Cloudの所有者限定URLを確認できない場合は、利用者が管理するMac／PCとiPhoneのプライベートネットワークで検証する構成を第一候補とする。履歴ゲートウェイの接続後に公開する。 [HTTPS構成・利用条件](HISTORY_FLOW_V2_HTTPS_PREVIEW.md)

## 運用担当者の接続前チェック

- 既存Botには一問一答のテスト管理・公開先も必要。既存のテストプロファイル、または `GOOGLE_SHEETS_SPREADSHEET_ID`・`PUBLIC_QUESTIONS_SPREADSHEET_ID` に、テスト用の別2冊を設定する。テストの一問一答をまだ用意していない場合は空のテストブックに既存スキーマの見出しを置き、関連IDを検証する段階で承認済みの公開列だけを用意する。本番管理データは複製しない。旧 `FLOW_*_SPREADSHEET_ID` は旧経路のテスト先が揃う場合だけ設定する。
- テスト専用サーバーを `DISCORD_GUILD_ID`、テストユーザーを `ADMIN_USER_IDS` に設定する。長文の2冊を設定し、`FLOW_V2_ENABLED=1` をこの実行機だけに設定する。専用作業ディレクトリの `local-history/flow-v2/` を使い、単一Botで管理する。
- 正式なHTTPSオリジンと本番インベントリが揃ったら、上記の分離チェックを行う。入力JSONの `test.sheets` は長文の2冊。別途、実効設定の一問一答の2冊と、設定した旧経路の接続先すべても本番インベントリに照合する。識別子が対応する管理／公開先と一致し、Botの接続先が許可サーバー1つで、Googleの共有先がテスト専用の権限を持つことを起動前に確認する。
- テスト機で `python bot/history_bot.py --check-config` を実行する。構成検査が成功し、全接続先と権限が確認できてから、管理者が `python bot/history_bot.py` で単一のテストBotを起動する。検査だけではリモートの権限やトークンの所属を確認できない。

## 実接続試験の順序

1. 校閲済み15題を、単元ごとのJSONにし、`/flow long validate` と `import` で検証・下書き登録する。CSVは作問CLIでJSONに変換する。 `list`・`show` で下書きを確認し、公開タブは空のままであることを確認する。
2. 担当者が校閲記録を確認して `review reviewed:true`、`approve`、`publish` を行う。変更ごとに計画を先に表示し、同じ操作者が新しい `plan_hash` と `apply:true` で確定する。非管理者、未承認の公開、重複ID、古いハッシュが拒否されることをテストする。ID・版・ハッシュを記録する。
3. 指定原文を `unpublish` し、参照を保った次版を `edit` して、再確認・再承認・再公開する。復旧は既存の保留ジャーナルの `recover` を使う。途中障害・タイムアウトなど実環境で安全に再現できない条件はモックで確認する。前後の正常なスナップショットをテスト環境内に保管する。
4. テスト用の両タブと同じ永続状態を使う運用プロセスで、`FlowV2Store.export_release_snapshot(actor=...)` を実行する。スナップショットをローカルで引き渡し、配信候補の生成手順で差分と全ハッシュを確認する。iPhone向けは隔離ビルドに限る。試験後はテストBotと配信を停止する。 [長文管理仕様](HISTORY_FLOW_V2_MANAGEMENT.md)・[配信候補の生成](HISTORY_FLOW_V2_RELEASE.md)

## 履歴デモのローカル利用

```sh
node scripts/build-iphone-preview.mjs iphone-review-c4-history-final --history-emulator
npx firebase emulators:start --config firebase.history-demo.json --project demo-vocab-app-security --only firestore,auth
python3 -m http.server 3000 --bind 127.0.0.1 --directory dist/iphone-review-c4-history-final
```

一時ディレクトリ名は未使用のものを選ぶ。Cloud内のブラウザーから `http://127.0.0.1:3000` を開く。世界史の流れの長文設定で「長文履歴・弱点分析（デモ）」を開き、`@example.test` の架空のメールと専用パスワードでデモアカウントを作成できる。承認済みの公開候補15題、関連する公開一問一答、長文採点、保留の同期、分析、優先復習、履歴消去を試せる。既存形式と通常教材の読み込みは隔離プレビューの模擬データを使う。

SDKと履歴接続はこのビルドにのみ含まれる。専用オリジンのCSPを用い、通信先を同一オリジンと固定のループバックポートに制限する。試験ブラウザーはSDKの外部疎通確認も遮断する。履歴付きデモの起動には安全なコンテキストとホスト `127.0.0.1` が必要。CloudのループバックURLをiPhoneから開くことはできない。

アプリの再読み込みと、エミュレータの終了は別。再読み込みでは同じテストUIDの確定済み履歴と未同期の採点メタデータを復元できる。エミュレータの初期構成ではプロセス終了でサーバー側のテストデータは消える。終了するには両コマンドをCtrl+Cで停止し、必要に応じて成果物フォルダとテストブラウザーのサイトデータを削除する。本番で使うパスワードを入力しない。 [iPhone実機チェックリスト](ai-handoff/IPHONE-CHECKLIST.md)
