"""Stage the approved long-form data for the existing Pages workflow."""
import argparse
import csv
from functools import lru_cache
from hashlib import sha256
import importlib.util
import io
import json
import os
from pathlib import Path
import re
from time import sleep
from tempfile import TemporaryDirectory
from urllib.request import HTTPRedirectHandler, Request, build_opener

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('flow_release', ROOT / 'scripts/prepare-history-flow-v2.py')
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)

PAGES = 'https://hk0984.github.io/vocabulary-app/'
CONTENTS = 'https://api.github.com/repos/Hk0984/vocabulary-app/contents/release-input/'
INPUT_NAMES = {'snapshot': ('history-flow-v2.json', 25 * 1024 * 1024), 'qa': ('public-qa.csv', 10_000_000),
               'quiz': ('history-quiz-reviewed.csv', 10_000_000)}
PASSAGE = re.compile(r'history-flow-v2-content/[a-z][a-z0-9_-]{0,63}\.json')
HEX = re.compile(r'[0-9a-f]{64}')
BUILD = re.compile(r'[0-9a-f]{20}')
# Keep these names recognizable when a rollback builds the shell preceding C-6.
C6_SHELL_ASSETS = {'study-progress.css', 'study-progress-core.js', 'study-progress-store.js', 'study-progress.js'}
MAX_ASSET = 32 * 1024 * 1024
MAX_TOTAL = 96 * 1024 * 1024


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def fetch(url, limit, *, token=None):
    headers = {'User-Agent': 'vocab-app-material-release', 'Cache-Control': 'no-cache'}
    if token:
        headers.update(Authorization='Bearer ' + token, Accept='application/vnd.github.raw+json')
    with build_opener(NoRedirect()).open(Request(url, headers=headers), timeout=25) as response:
        if response.geturl() != url or response.status != 200:
            raise ValueError('取得先または応答が不正です。')
        payload = response.read(limit + 1)
    if len(payload) > limit:
        raise ValueError('公開入力が容量上限を超えています。')
    return payload


@lru_cache(maxsize=1)
def known_assets():
    data = release.run_node(['--input-type=module', '-e',
        "import {WEB_FILES,HISTORY_REVIEW_INDEX} from './scripts/build-web.mjs'; console.log(JSON.stringify([...WEB_FILES,HISTORY_REVIEW_INDEX]));"])
    return set(json.loads(data)) | {'history-quiz-details.json'} | C6_SHELL_ASSETS


def manifest(data):
    value = json.loads(data, object_pairs_hook=release.unique_object)
    if (not isinstance(value, dict) or set(value) != {'buildId', 'files'}
            or not isinstance(value['buildId'], str) or not BUILD.fullmatch(value['buildId'])
            or not isinstance(value['files'], list) or not 1 <= len(value['files']) <= 550):
        raise ValueError('配信マニフェストの形式が不正です。')
    names, size = set(), 0
    for asset in value['files']:
        if (not isinstance(asset, dict) or set(asset) != {'name', 'bytes', 'sha256'}
                or not isinstance(asset['name'], str)
                or (asset['name'] not in known_assets() and not PASSAGE.fullmatch(asset['name']))
                or asset['name'] == 'release.json' or asset['name'] in names
                or type(asset['bytes']) is not int or not 0 <= asset['bytes'] <= MAX_ASSET
                or not isinstance(asset['sha256'], str) or not HEX.fullmatch(asset['sha256'])):
            raise ValueError('配信マニフェストに不明・重複・過大な資産があります。')
        names.add(asset['name'])
        size += asset['bytes']
    if size > MAX_TOTAL or not {release.CATALOG, 'index.html', 'sw.js'}.issubset(names):
        raise ValueError('公開版に必要なファイルがないか、容量上限を超えています。')
    return value


def snapshot_live(output, expected, *, fetcher=fetch):
    data = fetcher(PAGES + 'release.json', 256 * 1024)
    current = manifest(data)
    if expected and current['buildId'] != expected:
        raise ValueError('公開中のビルドIDが承認時と一致しません。')
    if output.exists() or output.is_symlink() or not output.parent.is_dir():
        raise ValueError('退避先には新しいディレクトリを指定してください。')
    with TemporaryDirectory(prefix='.live-', dir=output.parent) as scratch:
        stage = Path(scratch) / 'web'
        stage.mkdir()
        for asset in current['files']:
            name = asset['name']
            contents = fetcher(PAGES + name, asset['bytes'])
            if len(contents) != asset['bytes'] or sha256(contents).hexdigest() != asset['sha256']:
                raise ValueError('現在の公開資産とマニフェストが一致しません。')
            file = stage / name
            file.parent.mkdir(exist_ok=True)
            file.write_bytes(contents)
        if fetcher(PAGES + 'release.json', 256 * 1024) != data:
            raise ValueError('取得中に公開版が更新されました。')
        (stage / 'release.json').write_bytes(data)
        stage.rename(output)
    return current['buildId']


def approved_input(kind, commit, digest, token, *, fetcher=fetch):
    if not re.fullmatch(r'[0-9a-f]{40}', commit) or not HEX.fullmatch(digest) or not token:
        raise ValueError('固定コミットと管理者が照合したSHA-256を指定してください。')
    name, limit = INPUT_NAMES[kind]
    data = fetcher(CONTENTS + name + '?ref=' + commit, limit, token=token)
    if sha256(data).hexdigest() != digest:
        raise ValueError('入力ファイルのSHA-256が承認値と一致しません。')
    return data


def csv_rows(data):
    reader = csv.DictReader(io.StringIO(data.decode('utf-8-sig')), strict=True)
    rows = {}
    for row in reader:
        key = row.get('id')
        if not key or key in rows or None in row or None in row.values():
            raise ValueError('教材CSVに不揃いな行か重複IDがあります。')
        rows[key] = row
    return reader.fieldnames, rows


def stage_quiz_details(qa, quiz, previous):
    header, core = csv_rows(qa)
    _, supplements = csv_rows(quiz)
    if not supplements or any(key not in core or any(core[key][column] != row.get(column) for column in header)
                              for key, row in supplements.items()):
        raise ValueError('22列CSVの問題・正答・解説・分類が承認済み公開13列と一致しません。')
    previous_ids = json.loads(previous.read_bytes())['details'] if previous.is_file() else {}
    if any(key in core and key not in supplements for key in previous_ids):
        raise ValueError('現在公開中の問題の追加解説または地図が省略されています。')


def build_candidate(commit, digest, qa_digest, expected, output, *, quiz_digest='', fetcher=fetch, token=None):
    # Verify both the complete current public build and the precise inputs.
    # Scratch files and review material never enter the Pages upload directory.
    baseline = output / 'backup'
    snapshot_live(baseline, expected, fetcher=fetcher)
    with TemporaryDirectory() as scratch:
        qa = Path(scratch) / 'qa.csv'
        qa_data = approved_input('qa', commit, qa_digest, token, fetcher=fetcher)
        qa.write_bytes(qa_data)
        exported = release.run_node(['scripts/history-flow-v2-authoring.mjs', 'export-qa', str(qa)])
        ids = {item['id'] for item in json.loads(exported)['questions']}
    raw = approved_input('snapshot', commit, digest, token, fetcher=fetcher)
    snapshot = json.loads(raw, object_pairs_hook=release.unique_object, parse_constant=lambda _: release.fail('非有限数です。'))
    if not isinstance(snapshot, dict) or not snapshot.get('passages'):
        raise ValueError('全件撤回は別途レビューしてください。')
    quiz_data = approved_input('quiz', commit, quiz_digest, token, fetcher=fetcher) if quiz_digest else None
    if quiz_data is not None:
        stage_quiz_details(qa_data, quiz_data, baseline / 'history-quiz-details.json')
    diff = release.prepare(snapshot, baseline, output / 'review', public_question_ids=ids)
    if quiz_data is not None:
        (output / INPUT_NAMES['quiz'][0]).write_bytes(quiz_data)
    return diff


def guard_standard_build(baseline, web):
    old = release.baseline_passages(baseline)
    new = release.baseline_passages(web)
    if old != new:
        raise ValueError('通常ビルドが公開中の長文を上書きします。最新の承認済みスナップショットを指定してください。')


def guard_material_build(baseline, web, *, reviewed_details=False):
    for name in ('history-config.js', 'history-flow-config.js', 'history-quiz-details.json', 'history-flow-data.json'):
        if name == 'history-quiz-details.json' and reviewed_details:
            continue
        before, after = baseline / name, web / name
        if before.is_file() != after.is_file() or (before.is_file() and before.read_bytes() != after.read_bytes()):
            raise ValueError('教材専用ビルドで既存の接続設定・静的教材が変更されました。個別にレビューしてください。')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['stage', 'backup', 'guard', 'guard-material', 'review-build', 'check', 'verify'])
    parser.add_argument('--base', default='')
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--web', type=Path)
    args = parser.parse_args()
    if args.base and not BUILD.fullmatch(args.base):
        parser.error('公開ビルドIDが不正です。')
    try:
        if args.action == 'stage':
            if not args.base:
                raise ValueError('承認時の公開ビルドIDを指定してください。')
            args.out.mkdir()
            diff = build_candidate(os.environ.get('MATERIAL_COMMIT', ''), os.environ.get('MATERIAL_SHA256', ''),
                                   os.environ.get('MATERIAL_QA_SHA256', ''), args.base, args.out,
                                   quiz_digest=os.environ.get('MATERIAL_QUIZ_SHA256', ''),
                                   token=os.environ.pop('GH_TOKEN', None))
            print(json.dumps(diff, ensure_ascii=False, indent=2))
        elif args.action == 'backup':
            args.out.mkdir()
            print(snapshot_live(args.out / 'backup', args.base))
        elif args.action == 'guard':
            guard_standard_build(args.out / 'backup', args.web)
            guard_material_build(args.out / 'backup', args.web)
        elif args.action == 'guard-material':
            guard_material_build(args.out / 'backup', args.web,
                                 reviewed_details=(args.out / INPUT_NAMES['quiz'][0]).is_file())
        elif args.action == 'review-build':
            if not args.base or manifest((args.web / 'release.json').read_bytes())['buildId'] != args.base:
                raise ValueError('生成ビルドがレビュー済み候補と一致しません。')
        elif args.action == 'check':
            before = manifest((args.out / 'backup' / 'release.json').read_bytes())
            if manifest(fetch(PAGES + 'release.json', 256 * 1024)) != before:
                raise ValueError('準備完了後に公開版が更新されました。再承認してください。')
        else:
            expected = manifest((args.web / 'release.json').read_bytes())
            with TemporaryDirectory() as scratch:
                out = Path(scratch) / 'live'
                for retry in range(6):
                    try:
                        snapshot_live(out, expected['buildId'])
                        if manifest((out / 'release.json').read_bytes()) != expected:
                            raise ValueError('公開結果と承認済み資産が一致しません。')
                        break
                    except (OSError, ValueError):
                        if out.exists() or retry == 5:
                            raise
                        sleep(5)
            print(expected['buildId'])
    except (OSError, ValueError, TypeError, AttributeError, KeyError, RecursionError, csv.Error) as error:
        if type(error) is ValueError:
            print(str(error))
        else:
            print('教材取得・公開資産検証を完了できません。接続と承認入力を確認してください。')
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
