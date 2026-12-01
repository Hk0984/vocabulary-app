# ChatGPT向け世界史教材の作問・訂正

開始時に公開カタログと現行リビジョンを取得する。GitHubのリポジトリ内の静的版は参考スナップショット。本番の最新値は管理者が出力した公開用スナップショットと13列CSVを使う。

| 内容 | 参照先 |
| --- | --- |
| A 個別、B 共通語群、C 因果・文章補充、D 記述の2.0 | [スキーマ・コマンド](HISTORY_FLOW_V2_AUTHORING.md)・[A〜Dを含む完成例](../history-flow-v2-content/ming_ocean_voyages.json)・[原文一覧](../history-flow-v2-catalog.json) |
| E 文章順・同時代・既存複数空欄 | [1.0・1.1の管理仕様](HISTORY_FLOW_SHEETS_BOT.md)・[同時代・順序の完成例](../templates/history-flow.sample.json)・[複数空欄の完成例](../templates/history-flow-cloze.sample.json) |
| 一問一答と追加解説・地図 | [公開13列](../templates/history-public-13.csv)・[22列作問例](../templates/history-quiz-pilot-22.csv)・[作問と地図](HISTORY_QUIZ_AUTHORING.md) |
| 単元・地域・時代・世紀・属性 | [23単元](../history-flow-v2-catalog.json)・[地域マスター](../history-regions.json)・[分類定義](../history-classification.js)・[属性の仕様](STUDY_DATA_SPEC.md) |
| 知識IDと一問一答 | [既存21参照IDを照合した対応表](history-flow-v2-pilot-knowledge-links.json)・[公開用データを含む作問例](../config/history-quiz-reviewed.csv)。最新は管理者の `/qa-public` 出力から `export-qa` を実行する。 |

## 作問・訂正データと確認記録

- 新規原文は安定IDと初版を付ける。訂正は現行原文IDを維持し、 現行版を確認してからリビジョンを上げる。同じ知識なら既存知識IDと関連一問一答IDを使い、採点内容が別物なら空欄や知識IDの変更理由を記録する。長文CSVは `id,revision,passage_json`。JSON例のID・版の差分を同じ形式でCSVにも反映できる。
- 公開入力とは別の管理記録に、資料の識別子・版・該当節・参照日・参照範囲、対象の原文版・空欄／パターンID、変更理由、正答一意性、許容表記、共通語群の唯一の割当、確認者と確認状況を記録する。 [短い記録例](../templates/history-flow-v2-review.sample.json)
- Cでは原因・目的・手段・結果・影響のどれを問うかを決め、文法や文字数だけで正答が分からないこと、傍線周辺だけで済む問題と別段落が必要な問題を区別する。Eは史実の前後が一意で、同時期に並行した事象が別解にならないことを確認する。絵画や資料読解の新機能は今回の範囲外。
- 共通語群の別割当、非出題空欄・題名・本文からの直接露出、表記揺れ・同義語、時代や地域だけが明らかに違う誤答を独立に再確認する。機械検証は史実・意味の正しさを保証しない。資料が読めない、史実が未確定、意味上の別解が残る場合は未校閲として分離する。

```sh
node scripts/history-flow-v2-authoring.mjs export-qa public-qa.csv
node scripts/history-flow-v2-authoring.mjs validate-draft unit.json
node scripts/history-flow-v2-authoring.mjs plan-import --baseline verified-web unit.json
node scripts/history-flow-v2-authoring.mjs review-signals --baseline verified-web unit.json
node scripts/history-flow-v2-authoring.mjs validate unit.json
node scripts/history-flow-v2-authoring.mjs to-csv unit.json
node scripts/history-flow-v2-authoring.mjs from-csv unit.csv
node scripts/history-flow-v2-authoring.mjs coverage --qa public-qa.csv unit.json
```

関連IDが見つからない場合は対象知識を確かめて正しい既存IDに直す。照合未了なら公開を保留する。同一リビジョンで内容が衝突したら、両方を比較して現行版に差分を適用する。CSVの列・引用符の不一致はJSONから再変換する。機械検知の候補は校閲を経て採否を決める。 [日常の承認と公開](HISTORY_FLOW_OPERATIONS.md)

次回は校閲済み15原文・30パターン・10／23単元を基準とし、先史、ギリシア、ローマ、内陸アジア、中世ヨーロッパ、大西洋世界、近代ヨーロッパ、近代南北アメリカ、近現代アジア、オセアニア、世界大戦、冷戦、現代世界の基礎を優先する。別段落を手掛かりにするCと、順序に一意性があるEの見本も併せて作る。 [試作の校閲記録](HISTORY_FLOW_V2_PHASE3_REVIEW.md)
