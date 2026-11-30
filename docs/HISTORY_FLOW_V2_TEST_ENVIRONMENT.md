# C-4 テスト環境の導入

2026-11-30 JST、利用者はテスト専用Sheetsの読み書き、テスト専用Discord Bot、隔離HTTPSプレビュー、Firestoreデモでの保存・Rules検証を承認した。本番への書込み、mainへのマージ、本番配信は引き続き承認範囲外。

## 確認できた接続先

| 対象 | 状況 |
| --- | --- |
| Firestore・Auth | `demo-vocab-app-security`。専用の `firebase.history-demo.json` で `127.0.0.1:18080` と `127.0.0.1:19099` に固定。 |
| Sheets・Discord | テスト専用の管理・公開Sheets、BotアプリIDとサーバーID、およびテスト専用の接続設定の確認待ち。Cloudから実接続は未実施。 |
| iPhone用HTTPS | Cloudのポート3000は登録済み。所有者限定のHTTPS URLと接続できるテストバックエンドは確認できず、公開URLなし。CloudのループバックでChromiumと検証した。 |

実接続の前に、管理・公開Sheet ID、DiscordのアプリとサーバーID、Firebaseプロジェクト、プレビューのHTTPSオリジンを、運用担当者が把握している本番ID一覧と比較する。資格情報を含まないローカルJSONを `python scripts/check-history-flow-v2-test.py <profile.json>` に渡す。入力の構造と例は [テスト](../bot/tests/test_history_flow_test_preflight.py) を参照。ツールは入力されたIDの分離だけを確認する。実際の接続設定とIDの一致、対象アカウントの権限、テスト用BotのアプリID・許可サーバー、Sheetsの共有範囲は、資格を持つ運用担当者が接続前に確認する。判明しない場合は接続を止める。

実環境を準備する場合は、次の識別情報を共有できる安全な手段で確認する。トークン、秘密鍵、接続ファイルの内容はチャットやリポジトリに置かない。

- テスト専用の管理・公開SheetsのURLと、テスト専用BotのアプリIDおよびサーバーID。テスト用の実行環境にだけ接続を設定し、両シートにテスト用の主体を付与する。長文タブの数とヘッダは既存の管理仕様に従う。 [長文管理仕様](HISTORY_FLOW_V2_MANAGEMENT.md)
- Cloudの登録済みHTTP Previewポート3000について、所有者が開ける別オリジンのHTTPS URL。公開環境で必要な場合もAuth・Firestoreエミュレータの管理ポートを外部へ直接出さない。アクセス制御されたテストバックエンドが確定してから実機用に接続する。

## 履歴デモのローカル利用

```sh
node scripts/build-iphone-preview.mjs iphone-review-c4-history-final --history-emulator
npx firebase emulators:start --config firebase.history-demo.json --project demo-vocab-app-security --only firestore,auth
python3 -m http.server 3000 --bind 127.0.0.1 --directory dist/iphone-review-c4-history-final
```

一時ディレクトリ名は未使用のものを選ぶ。Cloud内のブラウザーから `http://127.0.0.1:3000` を開く。世界史の流れの長文設定で「長文履歴・弱点分析（デモ）」を開き、`@example.test` の架空のメールと専用パスワードでデモアカウントを作成できる。承認済みの公開候補15題、関連する公開一問一答、長文採点、保留の同期、分析、優先復習、履歴消去を試せる。既存形式と通常教材の読み込みは隔離プレビューの模擬データを使う。

SDKと履歴接続はこのビルドにのみ含まれる。専用オリジンのCSPを用い、通信先を同一オリジンと固定のループバックポートに制限する。試験ブラウザーはSDKの外部疎通確認も遮断する。履歴付きデモの起動には安全なコンテキストとホスト `127.0.0.1` が必要。CloudのループバックURLをiPhoneから開くことはできない。

アプリの再読み込みと、エミュレータの終了は別。再読み込みでは同じテストUIDの確定済み履歴と未同期の採点メタデータを復元できる。エミュレータの初期構成ではプロセス終了でサーバー側のテストデータは消える。終了するには両コマンドをCtrl+Cで停止し、必要に応じて成果物フォルダとテストブラウザーのサイトデータを削除する。本番で使うパスワードを入力しない。 [iPhone実機チェックリスト](ai-handoff/IPHONE-CHECKLIST.md)
