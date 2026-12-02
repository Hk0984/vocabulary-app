# 学習画面の共通化と世界史の流れの統合

## 操作

- 「学習」は、既存のジャンル一覧に世界史一問一答と世界史の流れを加える。アカウント操作はヘッダーのメニューに置く。
- 演習中は上部に進捗、中央に問題と解説、下部に解答を配置する。長い選択肢は1列。スマートフォンでは本文、選択肢が多い場合は解答パネルの中もスクロールできる。PCの長文は左右に表示する。
- 四択・同時代判定では、PCの数字キーで選択し、採点後は同じ数字キーまたは Enter で進む。記述式は入力の確定と採点を分け、日本語IME変換中の操作を保留する。並べ替えはハンドルで移動するか、「上へ」「下へ」を使う。
- 結果は誤答から再演習できる。長文は演習の完全正答数と空欄正答率を分けて表示する。「学習状況」から長文履歴の同期・確認・消去と弱点分析にアクセスする。

## 教材・出題

| 項目 | 方針 |
| --- | --- |
| 採点 | 旧1.0／1.1は `HistoryFlow.session`、長文2.0は既存 `HistoryFlowV2`。同じ問題で採点を二重に走らせない。 |
| 形式 | A 個別選択、B 共通語群、C 因果関係・文章補充、D 記述、E 並べ替え、F 同時代判定。複数選択は、教材内の全形式が選ばれていることを条件にする。旧形式の属性がない空欄は、実際の個別選択または記述として扱う。 |
| 一覧・分類 | 2.0は既存の公開カタログから、旧形式は既存の公開設定から取得する。形式の絞り込みでは公開レビュー索引を利用し、本文は出題時に取得する。旧形式に登録されていない分類は適合対象外とする。世界史一問一答には正確な単元対応がないため、既存の地域・時代・世紀だけを使用する。 |
| 問題識別 | セッション内のキーで旧形式と2.0を分ける。並べ替えは同じ旧公開経路から1回だけ採用する。公開教材のID、データと履歴形式は共通利用する。 |
| 出題順 | ランダム、通史順、登録順。通史順は分類の既知の開始年代を使い、同年や年代未指定の場合は一覧の順番を保つ。登録順は長文カタログでの登録順、続いて旧形式の登録順。 |
| 解答総数 | 空欄補充は空欄数、並べ替えと同時代判定は各1解答。文章単位の選定で指定数に近づけるため、実際の解答数は文章とパターンの組合せで前後する。 |
| 履歴 | 長文2.0は既存のFirestore契約、共通の有効化設定、保存保留・再送・アカウント分離を使う。旧形式はセッション中の誤答と未演習だけを扱う。 |

## ローカル確認

```sh
npm test
.venv/bin/python -m unittest discover -s bot/tests
UI_BROWSER=/usr/bin/chromium node --test tests/history-flow-v2.browser.mjs tests/history-ui.browser.mjs tests/history-v2-web.browser.mjs
UI_BROWSER=/usr/bin/chromium npm run test:history:browser
npm run build:web -- --history-public-config config/history-public-rebuild.json --out dist/unified-study-ui
```

統合ブラウザー試験は合成教材を標準とする。照合済みの公開Sheets退避を21列のJSON値配列にした場合は、`UI_LEGACY_SNAPSHOT` にローカルファイルを指定して同じ試験を実行できる。写真の確認、設定の再読み込み、画面高、保存や停止は、Chromiumとループバックの検証として扱う。iPhone Safariでのキーボード表示、ホーム画面からの起動とキャッシュ更新は実機確認として記録する。

## 276原文の配信候補と切り戻し

- 旧版 `629c37d4ecfcdff13c5c` の305ファイルをハッシュ照合して退避。ZIPのSHA-256は `08b8bd0349bedb73fcbc4484114642e700fc36140154bd2b5fe66fd07c3af3cf`。バックアップと同じバイト列は、旧版公開時のmainと下表の固定入力から再生成できる。 [旧版配信実行](https://github.com/Hk0984/vocabulary-app/actions/runs/46893312353)
- 本番に公開した `b0549f71ebc31e106514` の307ファイルは承認候補と全バイト一致。旧版との変更は `index.html`、`script.js`、`history_questions.js`、`history-flow-v2-ui.js`、`sw.js`、`release.json` と、新規 `study-ui.css`、`study-ui.js`。 [公開なしの候補実行](https://github.com/Hk0984/vocabulary-app/actions/runs/46931920570)・[本番公開](https://github.com/Hk0984/vocabulary-app/actions/runs/46978585575)

| 既存ワークフローの入力 | 値 |
| --- | --- |
| `history_environment` | `rebuild_v1` |
| `material_commit` | `6d12c20f665d1e267125ccdee2595b000082d6ed` |
| `material_sha256` | `eaec5426f901c6fed1b1f62dc471958cac7dbf94346fbbbc1ace2f1462f8c09c` |
| `material_qa_sha256` | `c882d7c26523edb4ce2baa12ba55270c30f24f3763496863cb2aa7d52a260810` |
| `material_base` | `629c37d4ecfcdff13c5c` |
| `material_review_build` | 本番反映の際に `b0549f71ebc31e106514` |
| `material_quiz_sha256` | 空欄。既存コードに含まれる承認済み解説・地図の公開資産から変更なし。 |

1. mainマージとPages本番反映は個別承認。マージ後にmainの差分と現行manifestを再確認し、同じ固定入力で `deploy=false` を実行する。候補ID、全原文、教材・接続資産を再照合する。双方のビルドIDが合う場合に限り、本番反映の承認へ進む。変化があれば新しい現行版を退避し、再審査する。
2. 承認後は `Prepare web release (manual)` の既定の同一手順を使う。 `material_review_build` を照合し、公開実行のバックアップを保存し、公開後もmanifest全件を照合する。 [承認設定・手順](HISTORY_FLOW_V2_RELEASE.md)
3. 復旧は別途承認の上、UI変更をmainで差し戻し、同じ `material_commit` とハッシュで `deploy=false` の復旧候補を生成する。 `material_base` は復旧時に読み取った現行公開ビルドを用いる。旧版 `629c37d4ecfcdff13c5c` と305ファイルの全バイト一致を確認してから復旧反映を行う。別の教材公開が先に行われた場合は、その時点の承認済み教材を保持して復旧案を再検証する。

Chromiumの再現には `UI_RELEASE_BASELINE`（前版の退避ディレクトリ）、`UI_RELEASE_CANDIDATE`（候補）、`UI_QA_SNAPSHOT`、`UI_LEGACY_SNAPSHOT` を指定し、`node --test --test-name-pattern='release candidate' tests/history-flow-v2.browser.mjs` を実行する。Service Worker試験はループバック上で実際に更新する。登録・有効化を待ってから再読み込みし、試験の一部で通信とキャッシュ欠損を切り分ける。
