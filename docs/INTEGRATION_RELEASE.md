# P7・C-7 統合公開判定（2026-12-15 JST）

**公開候補。実環境の変更は未承認・未実施。** 起点 main `ab4b2e0`。#19 `512c173` と #18 `01f8718` の両方を取り込んだ `integration/study-daily-release` を一つのレビュー対象とする。#18 と #19 を個別に重ねてマージしない。

## 本人・管理者の実施順

1. **実機確認**。既存の管理端末から隔離したHTTPSの確認環境で候補を開く。iPhone Safariとホーム画面版でライト・ダーク、教材・ブックマーク・SRS・設定復元、配信通史の取込→閲覧→四択、外部タイマーの一時停止、長文・キーボード・小画面での操作を確認。5分以上学習し、ロック、復帰、アプリ切替、オフライン再読込、通信復帰、同時端末を試す。本番アカウントでの保存は承認した段階以降に限定する。
2. **統合承認**。レビュー後に統合候補のみをmainへマージ。Pagesの手動ワークフローを `deploy=false`、`published_base=90cb16a943112ea9b522` で実行し、下表の候補IDと教材保持を確認する。現行ビルド・main・Rulesが変わっていれば再照合し、差分を承認するまで止める。
3. **Rules適用承認**。運用中のRulesとスイッチ状態を管理端末へ退避し、下表の旧Rulesと照合する。公開時の記録に基づく旧版であり、稼働中のRulesを今回は取得していない。`studyProgressSettings/global.enabled` を一時停止し、生成した統合Rulesだけを適用する。ルートの firestore.rules、改善版、デモ版、断片だけでは履歴・学習機能が欠ける。既存の historyFlowSettings は変更しない。通常履歴の本人限定、ゲスト拒否、従来のパスと既存アカウントの閲覧を確認する。
4. **Pages公開承認**。同じmain SHA・published_baseで `published_review_build=71f40ec8269d4adc8a2b`、`deploy=true`、確認欄 `REPLACE_PRODUCTION` を使う。教材差替用パラメータは空。公開版のマニフェストと候補を比較後、スイッチを元に戻す。旧タブを閉じPWAを再起動し、新キャッシュで表示・オフライン復帰を確認する。
5. **本人照合**。既存アカウントで過去の正答数・復習予定を確認。学習開始後5分以上経過した別端末の「学習状況」で未確定表示、終了後の確定と時間・解答数を確認。同時刻の外部実績は時刻を入力して重複を除く。通常授業は集計外。本人の承認なしにダミー実績を本番へ投入しない。
6. **日次連携**。既存の非公開「単語学習｜日次実績（JST）」だけを使用。[認証・トリガー・定期タスク設定](STUDY_DAILY.md#運用開始手順) に従い、前日分を手動出力と比較。翌日0:30の読取と6時台の補正まで確認する。教材配信の chronicle_public は別ファイルであり、実績を書かない。配信シートの閲覧設定と実タスクの教材書込は未変更。配信教材はJSON取込でも利用可能。

## 検証した成果物

| 対象 | 値 |
| --- | --- |
| 現行Pages | 90cb16a943112ea9b522、316ファイル。公開元 624c77e |
| 候補 | 71f40ec8269d4adc8a2b、317ファイル。追加は study-chronicle.js |
| 旧Rules SHA-256 | 0577d0af5372c090adad77a6b1993a4acbd4aaf35110153b988d1762b029431c |
| 統合Rules SHA-256 | 0b2959c8f5a7a0315c35b78f01861bebe959f540a7c7a965c8652467445c5ba3 |

- 公開マニフェストの全資産を照合。通常5教材のIDは200、332、364、302、283件（計1,481件）。本文全件の再監査はしていない。一問一答は本番専用13列タブの1,551 IDが承認済みCSVと順序まで一致。旧タブ430件は不使用。流れは公開旧形式61題＋276原文（859パターン）で337題・920パターン。教材保持ガード成功。
- Node 233件、Bot 159件、Firestore 32件（通常6、改善11、長文8、学習7）、Chromium 41件。計465件。通常ブラウザ実行で条件付きの2件は公開候補指定で別に成功。教材テストは取得した公開旧形式61題と承認済み一問一答CSVで確認。PWAは localhost で旧版→待機→新キャッシュ38ファイル、オフライン画面、再接続時の教材再取得、キャッシュ欠損時の拒否を確認。実機、本番認証、実トリガーは未検証。
- #7 の非匿名本人限定、旧再帰許可の撤去、匿名→メール連携の認可試験、認証・履歴の例外詳細抑制を採用。旧再帰許可は負例テスト内のみ。現行の教材保持・レビューID確認を上書きする旧ワークフロー、Bot、依存更新は除外。#7 の同一SHAレビュー強制は今回自動化していないため、上記の運用で照合する。
- 追加のRules差分は利用バッチ、外部区分と時間区間、途中のアプリ記録の更新に限定。確定済み記録は更新不可。既存の手動編集、削除記録、旧版形式を受理。複数端末の再送と最終確定後の遅延更新拒否をエミュレーターで確認。

## 再現と復旧

クラウドの出力は dist/integration 以下。公開教材、退避物、実設定はGitへ追加しない。新しい作業場所での再現例は次の通り。公開タブの21列の値配列は管理端末から legacy.json に渡す。旧教材がない場合、試験は合成データになる。

```sh
mkdir -p dist/integration
.venv/bin/python scripts/stage-history-material-release.py backup --base 90cb16a943112ea9b522 --out dist/integration/snapshot
node scripts/build-web.mjs --published-baseline dist/integration/snapshot/backup --out dist/integration/web
.venv/bin/python scripts/stage-history-material-release.py guard --out dist/integration/snapshot --web dist/integration/web
node scripts/build-study-progress-rules.mjs >dist/integration/candidate.rules
git show origin/materials/history-flow-v2-276-20261202:release-input/public-qa.csv >dist/integration/qa.csv
UI_RELEASE_BASELINE=dist/integration/snapshot/backup UI_RELEASE_CANDIDATE=dist/integration/web UI_QA_SNAPSHOT=dist/integration/qa.csv UI_LEGACY_SNAPSHOT=dist/integration/legacy.json node --test --test-name-pattern='release candidate' tests/history-flow-v2.browser.mjs
```

異常時は時刻トリガーと学習同期を停止し、旧版Webを退避物から戻す。公開元624c77eのビルダーと退避した公開資産で316ファイルのバイト一致を確認済み。新形式の保留データがある限り互換Rulesを維持し、再送を確認する。緊急時のRules復元は退避した実版を使い、未確定記録の更新不能に注意。ローカルデータの消去・教材の再投入・履歴の一括移行は行わない。
