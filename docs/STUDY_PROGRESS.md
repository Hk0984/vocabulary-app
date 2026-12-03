# 総合学習記録の仕様・公開手順

## 利用者の操作

「学習状況」の「概要」で今日・今週・今月の時間、外部学習の記録、目標を確認する。「分析」と「記録」では期間を切り替えられる。分析は日・週・月単位の推移、科目・教材別の時間、科目・教材・ジャンル／単元別の成績を表示する。メール・パスワード認証で利用できる。

- 「外部学習を記録」で科目、教材・範囲、分数を入力する。必要に応じてメモと出題・解答・正答数を入力する。「前回の科目・教材を使う」、または入力時の候補で以前の内容を再利用できる。編集・削除は「記録」で行う。
- 「目標・科目を編集」で1日・1週間の総分数と、科目ごとの週間分数を設定する。科目名は自由入力できる。科目を名前変更しても、過去の記録は記録時の科目名を保つ。過去分を合わせたい場合は該当の外部記録を編集する。
- 「表示期間の記録・集計を出力」からJSON、CSV、ChatGPT用のテキストを作る。テキストにメモやIDは含めない。JSON・CSVは外部学習のメモを含む。CSVの先頭に数式として評価される文字が来る場合は、中立化して出力する。
- 目標の概要では当日・当週の実績を週全体の目標と比較する。指定期間で出力する目標は、設定中の1日分または1週間分を日数で按分した値。目標の変遷は保存しない。週は月曜始まり、日・週・月の境界は日本時間。
- 既存のジャンル別成績と長文履歴・弱点分析は従来の箇所で利用できる。過去の履歴から学習時間・日別成績を推定して取り込む処理は行わない。日別分析と出力は、新しい記録が対象。

## 計測と集計

- 通常単語帳、世界史一問一答、旧世界史の流れ、長文2.0は、既存の出題・採点確定時に件数を受け取る。元の採点処理、進捗フィールド、履歴IDは再利用し、ダッシュボードに既存履歴と同じ試行を再加算しない。現行単語帳の回答は選択式。長文・旧複数空欄の記述式は、既存の一括採点から集計する。
- 出題数は実際に表示した数。採点確定済みだけが解答数となる。単問・並べ替えは1問、長文は提示したパターン数、採点したパターン数、完答数、空欄数を別に集計する。同じセッション・日に同じ原文で再挑戦した場合、原文数は1件。通史は閲覧数のみ。手動学習で解答数の入力がない場合、正答率に算入しない。
- 最初の教材表示から、画面が表示されフォーカスがある時間を測る。タップ・キー・入力・スクロール等が90秒なければ計測を止める。背景化、フォーカス喪失、長文の通信待ち、結果画面の時間は除く。無操作90秒までは読書時間として見積もる。10秒ごとの確認が30秒超途切れた区間や、端末時計が大きく変わった区間は除く。計時は単調時計を使い、時間を日本時間の日付境界で分ける。深夜をまたいで採点した問題の成績は提示日に入れる。
- 計測は10秒ごとと出題・採点・画面移動でローカルに保存。終了や通常のタブ離脱で、その時点の記録を送信待ちにする。同じタブを再読み込みした場合は、残った途中記録を回収する。ブラウザーがタブの状態を復元しない強制終了や、端末ストレージを削除した場合は、未同期分を失う場合がある。演習画面の問題・入力そのものは復元しない。
- 複数端末が同時に演習した場合は独立したセッションとして集計する。同時に開いた画面の重複時間を推定して差し引かない。

## 保存・同期・権限

| パス | 主な内容 |
| --- | --- |
| `users/{uid}/studyProgressRecords/{id}` | 128ビット乱数のID。日本時間の日（Unix epochからの日数）、学習の種類・科目・教材・ジャンル・単元・形式、実測ミリ秒、件数。アプリ内記録はセッションID、開始／終了のepochミリ秒。外部記録はメモと登録時刻。 |
| `users/{uid}/studyProgressGoals/{id}` | `daily`／`weekly` または科目の乱数ID。期間・科目名・目標分数。 |
| `studyProgressSettings/global` | 管理者の同期スイッチ。`enabled` が単独の真偽値 `true` のときに同期を許可。他の値・欠落は停止。停止中も端末で記録できる。 |
| 端末ストレージ | UIDごとの記録キャッシュ、途中の記録、送信待ち。サインアウト・切替で同期済みキャッシュと競合表示を消し、未同期分を元のUID用に残す。ストレージを使えないときは画面で通知する。 |

自動計測は、セッション内の「JST日付×科目・教材・ジャンル・単元・形式・種類」ごとに1件を作成する。回答ごとのFirestore書き込みは行わない。解答文字列、単語本文、端末識別子は保存しない。登録・更新は版番号と変更IDを固定したトランザクションで行う。通信結果が不明なときは同じ変更IDで再照合する。他端末が先に編集した場合は利用者が採用する内容を選ぶ。削除は利用者の入力項目を消去し、古い再送の防止に必要なID・版・日付だけの削除記録に置き換える。旧ジャンルリセット・長文履歴リセットは専用パスに影響しない。

候補Rulesはパスの本人かつパスワード認証に限定する。自動記録の更新・削除、未知のフィールド、スコア範囲違反、別UID、匿名、スイッチの一般利用者による更新を拒否する。毎日の学習で利用するクエリは必要な期間に限定。期間指定は最大366日、読み取りは200件ずつ最大2,000件。上限到達時は期間を絞る案内を表示する。日付順の単一フィールド索引で読み、常時リスナーは追加しない。通常の表示は最近約30日と選択した期間だけを読み、同一画面の短時間切り替えで結果を再利用する。1変更は通常ドキュメント読取1件、書込1件と、Rulesのスイッチ参照。同期を伴う再読込でもスイッチは1回だけ読む。画面切替の読込範囲が進行中の読込に含まれるときはその結果を共有する。たとえば1人1日6記録・1回表示・30日分を表示するなら1日あたり概算190〜210読取・6書込。100人で約1.9〜2.1万読取・600書込。既存機能との合計、複数画面、索引、競合時の再試行は実測で確認する。

## 公開と復旧

PR #15はmain `99aeeaaabbceee71a9a09b4998f8a489ded63183` にマージ済み。公開なしActionsで再生成した候補 `c68c1371aada1ea47b80` は、事前に検証した311ファイルすべてと一致した。作業開始時はmainと本番manifestを再確認し、変更があれば候補を照合し直す。 [mainの候補Actions](https://github.com/Hk0984/vocabulary-app/actions/runs/47029161872)・[候補ZIP](https://github.com/Hk0984/vocabulary-app/actions/runs/47029161872/artifacts/15683835070)

### 1. 現行Rulesの確認・退避（本番操作の前に実施）

1. 管理端末で Firebase Console の既存プロジェクト `vocab-app-f6f57` → **Firestore Database → (default) → Rules** を開く。公開履歴から現在有効な版の全文を取得する。編集中の内容とは別に、公開日時と取得できる場合はリリースIDを控える。
2. リポジトリ外の自分だけが扱うフォルダーに `firestore-current.rules` として保存する。今回の候補が想定する基準は `docs/firestore.history-release.rules`。本番 `studyProgressSettings/global` の有無と、既にある場合はフィールド・値も控える。利用者の記録本文や認証情報の取得は不要。
3. Pagesの現行版は `b0549f71ebc31e106514`。変更直前に [本番manifest](https://hk0984.github.io/vocabulary-app/release.json) で確認し、同じ版の場合は307ファイルを照合して保存した退避を使える。再取得するなら、空いている出力先を指定する。

```sh
mkdir -p dist
python3 scripts/stage-history-material-release.py backup --base b0549f71ebc31e106514 --out dist/c6-before-production
```

コマンドは `b0549f71ebc31e106514` を表示し、`dist/c6-before-production/backup/` にmanifestを含む307ファイルを保存する。WindowsでPythonランチャーを使う場合は `python3` を `py -3` に読み替える。現行IDが変わっていたら、承認対象を照合し直す。

### 2. 合意した候補Rulesを生成・検証

マージ済みmainを取得する。Node 24とJava 21以上を使用する。BOM、CRLF、末尾改行の有無だけをそろえて退避Rulesを既知の版と比較する。それ以外の差分や権限の差分があれば、生成器は停止する。候補を公開する前に適用中の版を基準に検証をやり直す。

```sh
mkdir -p dist
node scripts/build-study-progress-rules.mjs "$HOME/vocabulary-app-backups/firestore-current.rules" > dist/study-progress.rules
sha256sum dist/study-progress.rules
git diff --no-index -- docs/firestore.history-release.rules dist/study-progress.rules
npm run test:rules:study
```

Windows PowerShellでの同等の操作。

```powershell
New-Item -ItemType Directory -Force dist | Out-Null
cmd /d /c 'node scripts\build-study-progress-rules.mjs "%USERPROFILE%\vocabulary-app-backups\firestore-current.rules" > dist\study-progress.rules'
if ($LASTEXITCODE -ne 0) { throw '現行Rulesが一致しないため、公開作業を停止します。' }
Get-FileHash -Algorithm SHA256 dist/study-progress.rules
git diff --no-index -- docs/firestore.history-release.rules dist/study-progress.rules
npm.cmd run test:rules:study
```

候補RulesのSHA-256は `e482c196e3a1a2b7e7876773e30d3e6c7bc5b513907d32932e058f6714de1537`。差分はC-6専用の設定・記録・目標ヘルパーとパス追加で、既存進捗・長文履歴の許可は維持する。差分があるため `git diff --no-index` は終了コード1を返す。エミュレータでは4件が成功する。依存が未導入の場合は先に `npm ci --ignore-scripts` を実行する。

### 3. 同期停止のまま、本番Rules・Pagesを適用

1. Rules適用の承認後、Firebase Console の **Firestore Database → Data** で `studyProgressSettings/global` のフィールドを `enabled`、型を **boolean**、値を **false** とする。新規ならコレクションIDは `studyProgressSettings`、ドキュメントIDは `global`。この設定はフィールド1個で照合する。既存の長文用 `historyFlowSettings/global` は従来どおり。
2. **Rules** にハッシュを確認した `dist/study-progress.rules` の全文を貼り付けて **公開**。公開履歴で新しい版を確認し、同期停止のまま通常単語帳と既存履歴を1回確認する。
3. Pages公開承認後、GitHub Actions の **Prepare web release (manual)** を **main** から実行する。事前の公開なし実行で、対象main、ビルドID、全311ファイルと教材ハッシュを照合する。入力値は下表。最後のビルドIDはマージ後に照合したものを使う。

| 入力 | 値 |
| --- | --- |
| `deploy` | `true` |
| `confirmation` | `REPLACE_PRODUCTION` |
| `history_environment` | `rebuild_v1` |
| `material_commit` | `6d12c20f665d1e267125ccdee2595b000082d6ed` |
| `material_sha256` | `eaec5426f901c6fed1b1f62dc471958cac7dbf94346fbbbc1ace2f1462f8c09c` |
| `material_qa_sha256` | `c882d7c26523edb4ce2baa12ba55270c30f24f3763496863cb2aa7d52a260810` |
| `material_quiz_sha256` | 空欄 |
| `material_base` | `b0549f71ebc31e106514`（現在の公開manifestで再確認） |
| `material_review_build` | `c68c1371aada1ea47b80` |

`build`・`deploy`・`verify` の成功を確認する。Actionsは旧版の退避、現在のベース照合、新版全ファイルのハッシュ照合を行う。Pagesを開き、長文と通常学習を各1問解き、新画面の同期停止表示と既存学習を確認する。 [公開Actions](https://github.com/Hk0984/vocabulary-app/actions/workflows/web-release.yml)

### 4. 同期を有効化して実機確認

1. Rules・Webの確認と有効化の承認後、管理端末で `studyProgressSettings/global.enabled` を boolean の `true` にする。
2. Safariのタブとホーム画面PWAを閉じて開き直す。同じアカウントで外部記録を1件保存し、別端末の「同期・再読み込み」で1件だけ表示されることを確認する。片方で編集して他方に反映させ、別UIDでは表示されないことを確認する。
3. 通常単語帳で回答し、背景化・画面ロックから復帰して終了する。通信切断中の記録は未同期と表示され、復帰・PWA再起動後に1件だけ同期することを確認する。 [iPhoneチェックリスト](ai-handoff/IPHONE-CHECKLIST.md#総合学習記録の確認)

### 5. 停止・切り戻し

1. 重複・別UIDの表示・読み書き異常があれば、`studyProgressSettings/global.enabled=false` に戻す。通常学習とC-4の長文履歴を確認し、ビルドID・発生時刻・症状を控える。
2. Rulesが原因の場合は、個別承認後に手順1で退避した全文を再公開する。C-6の追加ドキュメントは残る。管理端末から削除する作業は不要。
3. Web自体の切り戻しが必要なら、個別承認後にC-6のマージを戻すPRを作る。その復旧PRにはC-6版の `scripts/stage-history-material-release.py` を残し、切替直前のC-6資産を許可リストで検証できるようにする。上表の同じ教材入力と、切り戻し時点の現行manifest IDを `material_base` として `deploy=false` を実行する。本番ベース以降に別の教材変更がない場合、候補は `b0549f71ebc31e106514`／307ファイルになり、退避済み旧版と全バイト一致する。照合と個別承認後に公開し、Service Workerの更新を確認する。
