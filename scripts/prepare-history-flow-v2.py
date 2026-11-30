"""Prepare a new review directory from a reconciled, offline publication snapshot."""
import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'bot'))
from flow_store import digest  # same canonical content hash used for approvals

CATALOG = 'history-flow-v2-catalog.json'
CONTENT = 'history-flow-v2-content'
SAFE_ID = re.compile(r'[a-z][a-z0-9_-]{0,63}')
MAX_SNAPSHOT = 64 * 1024 * 1024
MAX_PASSAGE = 120 * 1024
VERIFY = """import {readFlowV2Assets} from './scripts/build-web.mjs';
try {
    const files = await readFlowV2Assets(process.argv[1]);
    if (process.argv[2] === 'baseline') {
        const passages = [...files].filter(([name]) => name.startsWith('history-flow-v2-content/'))
            .map(([, bytes]) => JSON.parse(bytes.toString('utf-8')));
        process.stdout.write(JSON.stringify(passages));
    }
}
catch { process.exitCode = 1; }"""


def fail(message):
    raise ValueError(message)


def unique_object(items):
    value = dict(items)
    if len(value) != len(items):
        fail('JSONのキーが重複しています。')
    return value


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'), allow_nan=False).encode('utf-8')


def read_json(file, limit):
    if file.is_symlink() or not file.is_file() or file.stat().st_size > limit:
        fail('入力ファイルの種類またはサイズが不正です。')
    with file.open('rb') as source:
        contents = source.read(limit + 1)
    if len(contents) > limit:
        fail('入力ファイルがサイズ上限を超えています。')
    return json.loads(contents.decode('utf-8'), object_pairs_hook=unique_object,
                      parse_constant=lambda _: fail('JSONの数値が不正です。'))


def publication(snapshot):
    if (not isinstance(snapshot, dict) or set(snapshot) != {'schema_version', 'publication', 'passages'}
            or snapshot['schema_version'] != '1.0'
            or not isinstance(snapshot['publication'], list)
            or not isinstance(snapshot['passages'], list)
            or len(snapshot['passages']) != len(snapshot['publication']) or len(snapshot['passages']) > 500):
        fail('公開スナップショットの形式または件数が不正です。')
    receipts = {}
    for entry in snapshot['publication']:
        if (not isinstance(entry, dict) or set(entry) != {'id', 'revision', 'status', 'sha256'}
                or entry['status'] != 'published'
                or not isinstance(entry['id'], str) or not SAFE_ID.fullmatch(entry['id'])
                or type(entry['revision']) is not int or not 1 <= entry['revision'] < 2**53
                or not isinstance(entry['sha256'], str) or not re.fullmatch('[0-9a-f]{64}', entry['sha256'])
                or entry['id'] in receipts):
            fail('公開記録に未公開・重複・不正な原文があります。')
        receipts[entry['id']] = entry
    passages = {}
    for raw in snapshot['passages']:
        if not isinstance(raw, dict) or not isinstance(raw.get('id'), str):
            fail('原文IDが不正です。')
        key = raw['id']
        receipt = receipts.get(key)
        if (key in passages or not receipt or type(raw.get('revision')) is not int
                or raw['revision'] != receipt['revision'] or len(encode(raw)) > MAX_PASSAGE
                or digest(raw) != receipt['sha256']):
            fail('公開記録と原文のID・リビジョン・ハッシュが一致しません。')
        passages[key] = raw
    return passages


def run_node(arguments, *, payload=None):
    result = subprocess.run(['node', *arguments], input=payload, capture_output=True,
                            cwd=ROOT, timeout=90, check=False)
    if result.returncode:
        fail('長文の一覧・本文または配信資産の検証に失敗しました。')
    return result.stdout


def baseline_passages(directory):
    payload = run_node(['--input-type=module', '-e', VERIFY, str(directory), 'baseline'])
    return {item['id']: item for item in json.loads(payload)}


def diff_passages(before, after):
    def meta(item):
        return {'revision': item['revision'], 'sha256': digest(item)}
    diff = {'added': [], 'changed': [], 'removed': []}
    for key in sorted(before.keys() | after.keys()):
        prior, current = before.get(key), after.get(key)
        if prior is None:
            diff['added'].append({'id': key, 'after': meta(current)})
        elif current is None:
            diff['removed'].append({'id': key, 'before': meta(prior)})
        elif meta(prior) != meta(current):
            if current['revision'] <= prior['revision']:
                fail(f'原文 {key} の内容が既存版と衝突しています。リビジョンを確認してください。')
            diff['changed'].append({'id': key, 'before': meta(prior), 'after': meta(current)})
    return diff


def prepare(snapshot, baseline, output, *, public_question_ids=None):
    baseline, output = Path(baseline).absolute(), Path(output).absolute()
    if output.exists() or output.is_symlink() or not output.parent.is_dir():
        fail('既存ディレクトリを保持するため、未使用の出力先を指定してください。')
    current = publication(snapshot)
    previous = baseline_passages(baseline)
    difference = diff_passages(previous, current)
    catalog = run_node(['scripts/history-flow-v2-authoring.mjs', 'catalog', '-'],
                       payload=encode([current[key] for key in sorted(current)]))
    if public_question_ids is not None:
        for key, passage in current.items():
            items = [passage, *passage.get('blanks', [])]
            if any(question not in public_question_ids for item in items for question in item.get('history_question_ids', [])):
                fail(f'原文 {key} に照合できない一問一答IDがあります。')
    with TemporaryDirectory(prefix='.flow-v2-review-', dir=output.parent) as temporary:
        stage = Path(temporary) / 'candidate'
        directory = stage / CONTENT
        directory.mkdir(parents=True)
        (stage / CATALOG).write_bytes(catalog)
        hashes = {CATALOG: sha256(catalog).hexdigest()}
        for key, item in current.items():
            filename = key + '.json'
            contents = encode(item)
            (directory / filename).write_bytes(contents)
            hashes[f'{CONTENT}/{filename}'] = sha256(contents).hexdigest()
        run_node(['--input-type=module', '-e', VERIFY, str(stage)])
        (stage / 'review-diff.json').write_bytes(encode(difference) + b'\n')
        (stage / 'review-integrity.json').write_bytes(encode(hashes) + b'\n')
        if output.exists() or output.is_symlink():
            fail('出力先が既に使用されています。')
        os.rename(stage, output)
    return difference


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--snapshot', type=Path, required=True)
    parser.add_argument('--baseline', type=Path, required=True)
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--qa', type=Path, help='Optional local public 9/13-column Q&A export')
    args = parser.parse_args()
    try:
        snapshot = read_json(args.snapshot, MAX_SNAPSHOT)
        questions = None
        if args.qa is not None:
            exported = run_node(['scripts/history-flow-v2-authoring.mjs', 'export-qa', str(args.qa.absolute())])
            questions = {question['id'] for question in json.loads(exported)['questions']}
        print(json.dumps(prepare(snapshot, args.baseline, args.out, public_question_ids=questions),
                         ensure_ascii=False, indent=2))
    except (OSError, ValueError, TypeError, KeyError, AttributeError, RecursionError, subprocess.SubprocessError) as error:
        if type(error) is ValueError:
            print(str(error), file=sys.stderr)
        else:
            print('公開候補の生成を完了できません。入力・権限と空き容量を確認してください。', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
