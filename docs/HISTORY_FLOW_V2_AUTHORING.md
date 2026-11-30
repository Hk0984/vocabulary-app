# 世界史の流れ 2.0 の教材作成

[長文教材のデータ仕様](HISTORY_FLOW_V2.md) と [単元マスター](../history-flow-v2-catalog.json) に従い、既存の世界史一問一答と確認できる資料から教材を作成する。学習アプリは作成済みの教材を出題する。出典とレビューは [管理用記録テンプレート](../templates/history-flow-v2-review.sample.json) を複製して原文ID・リビジョン単位で管理する。

## 一問一答のエクスポート

専用の公開シートから取得したUTF-8 CSV、または公開9列・13列の見出しと行を含むSheets形式のローカルJSONを使う。JSONは行の配列、`history` に行の配列を持つ単一キーのオブジェクト、または `values` に行の配列を持つSheets API応答を受け付ける。API応答の補助キーは `range` と `majorDimension`（`ROWS`）に限る。公開シートのID・設問・正答・誤答・解説を維持し、分類と年代範囲をコード配列と数値の組に展開する。9列では地域・時代を未分類とする。`source_id` は既存教材の参照IDとして扱い、出典の確認には元の資料を使う。

```sh
node scripts/history-flow-v2-authoring.mjs export-qa public-history.csv > qa-reference.json
```

管理列、余分な属性が付いたJSON、同一IDの行、既存の分類と矛盾する行はエラーになる。作問担当には公開可能なエクスポートと対象単元、既存の `knowledge_id` 対応表があればその対象分、利用条件を確認できる資料を渡す。

## 作問担当への依頼

> 単元マスターの指定単元について、政治・経済・社会・文化や地域をまたぐ関係を整理してください。先に高校世界史で押さえる知識・因果関係と、既存の一問一答で裏付けを補う必要がある箇所を列挙してください。薄い単元の基礎教材を優先してください。
>
> 一問一答のIDはそのまま参照してください。同じ知識に割り当て済みの `knowledge_id` があれば再利用し、新規対応は管理用記録に提案を残してください。大学・研究機関・博物館・公的機関・百科事典から、各主張を確認できるページ・節を示してください。説明文は自分の言葉で書き、創作した文章を一次史料として扱わないでください。
>
> 説明文と候補空欄を1原文につき最大20件、学習用の出題パターンを複数提案してください。通史・同時代比較・テーマ史を組み合わせ、中国史、ヨーロッパ史、地域横断を含めてください。用語、背景・目的・手段・結果の区別、離れた段落を照合して解く問題を含めてください。出題しない候補の正答を埋めた状態でも、該当する別パターンの解答が露出しないかを確認してください。
>
> 各記述式の許容表記を列挙してください。選択肢は文法・長さをそろえ、歴史的に正しいがその文脈で誤る候補には理由を付けてください。共通語群は一部の空欄だけを見ても正答が絞り切れない場合を含め、全文を読んだときに正解の割り当てが一通りになるかをすべての出題パターンで確認してください。
>
> 原文JSONと管理用記録を別に返してください。出典・史実・正答・利用条件が確認待ちの原文やパターンは `pending` の記録に分け、配信候補から外してください。どのパターンを管理者が再レビューすべきかを列挙し、公開操作は行わないでください。

管理用記録には、参照箇所、参照日、資料種別、発行元、利用条件、主張と資料の対応を記録する。編集で本文や解答条件が変わる場合は、原文リビジョンを上げ、該当する空欄・パターンと出典を再確認する。公開候補の `reviewed: true` は校閲済みパターンにだけ設定し、管理者の公開承認は別に扱う。

## オフライン検証と交換形式

```sh
node scripts/history-flow-v2-authoring.mjs validate-draft draft-passage.json
node scripts/history-flow-v2-authoring.mjs validate passage-a.json passage-b.json
node scripts/history-flow-v2-authoring.mjs to-csv passage-a.json passage-b.json > passages.csv
node scripts/history-flow-v2-authoring.mjs from-csv passages.csv > passages.json
node scripts/history-flow-v2-authoring.mjs coverage --qa public-history.csv passages.json > coverage.json
node scripts/history-flow-v2-authoring.mjs catalog passages.json > catalog-candidate.json
```

1ファイルに原文オブジェクト1件か、複数原文の配列を指定できる。CSVは `id,revision,passage_json` の3列で、セルには原文のJSONを格納する。ローカルの往復変換に使い、シートのセル上限に合わせた分割は管理連携で扱う。1入力ファイルとCSV出力は最大10 MB。変換・検証は同じブラウザ教材バリデーターを再利用し、セット内の原文ID重複、CSVとJSONのID・リビジョン不一致も検出する。

`validate-draft` は `reviewed: false` のパターンも検査し、確認待ちの件数を返す。通常の検証・交換・網羅性集計で扱うパターンには `reviewed: true` が必要。出典との照合や意味上の別解の確認は校閲担当が行う。

`coverage` は単元ごとの原文・候補・パターン数、原文がない単元、地域・時代・テーマ・難易度、関係の型、パターンで使った空欄の属性を集計する。原文や候補に付いたIDを言及、パターンに採用された空欄のIDを出題として数える。同一IDは言及率と出題率の分子で一度だけ数える。`--qa` を指定すると、公開一問一答に対する言及率と出題率、照合できない参照IDを確認できる。レビュー率は読み込んだパターンのフラグの集計。`relationships_with_assessed_endpoints` は関係の両端の知識IDが同一パターンの出題対象になった関係の数。出典の不足、知識マスターに未登録の重要事項、関係が実際に問われているかは、単元マスターと管理用記録を使って別途確認する。

`catalog` は入力した確認済み原文全件から、本文・解答・管理情報を含まない一覧候補を出力する。単元マスターを現行一覧から引き継ぐ。差分確認と公開承認を経て一覧を差し替える場合、原文はIDに対応する `history-flow-v2-content/<id>.json` に置く。
