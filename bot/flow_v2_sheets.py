"""Transport for dedicated History Flow 2.0 Sheets tabs."""

from dataclasses import dataclass
import hashlib
import json
import re

from flow_schema import FlowError


ADMIN_TAB = 'history_flow_v2_admin'
PUBLIC_TAB = 'history_flow_v2_public'
HEADERS = ('id', 'revision', 'chunk_index', 'chunk_count', 'sha256', 'record_json')
MAX_CELL_UNITS = 40_000
MAX_PASSAGES = 500
MAX_CHUNKS = 4
MAX_ROWS = 1 + MAX_PASSAGES * MAX_CHUNKS
MAX_REQUEST_BYTES = 2_000_000
MAX_PASSAGE_BYTES = 120 * 1024
MAX_ADMIN_BYTES = MAX_PASSAGE_BYTES + 1024
ID = re.compile(r'[a-z][a-z0-9_-]{0,63}')
SHEET_ID = re.compile(r'[A-Za-z0-9_-]{1,128}')
HASH = re.compile(r'[a-f0-9]{64}')
EMPTY_ROW = [''] * len(HEADERS)
ADMIN_KEYS = {'passage', 'status', 'approval'}
PUBLIC_REQUIRED = {
    'schema_version', 'id', 'revision', 'title', 'body', 'unit_id', 'area_codes', 'period_codes',
    'century_codes', 'time_ranges', 'themes', 'axis', 'difficulty', 'length', 'explanation', 'blanks', 'patterns',
}
PUBLIC_OPTIONAL = {'knowledge_ids', 'relationships', 'timeline', 'history_question_ids'}


def _digest(value):
    return hashlib.sha256(value.encode('utf-8')).hexdigest()


@dataclass(frozen=True)
class FlowV2Targets:
    admin_id: str
    public_id: str

    def __post_init__(self):
        ids = (self.admin_id, self.public_id)
        if not all(isinstance(value, str) and SHEET_ID.fullmatch(value) for value in ids) or ids[0] == ids[1]:
            raise FlowError('長文Flowには別々の管理用・公開用スプレッドシートIDが必要です')

    def endpoint(self, side):
        if side == 'admin':
            return self.admin_id, ADMIN_TAB
        if side == 'public':
            return self.public_id, PUBLIC_TAB
        raise FlowError('長文Flowのシート種別が不正です')


def _object(items):
    result = dict(items)
    if len(result) != len(items):
        raise ValueError('duplicate object key')
    return result


def _reject_constant(value):
    raise ValueError('invalid JSON constant')


def _content(side, record_id, value):
    if side == 'admin':
        if not isinstance(value, dict) or value.keys() != ADMIN_KEYS:
            raise FlowError('長文Flowの管理行の形式が不正です')
        if value['status'] not in ('draft', 'reviewed', 'approved', 'published'):
            raise FlowError('長文Flowの教材状態が不正です')
        approval = value['approval']
        if not isinstance(approval, str) or (
            not HASH.fullmatch(approval) if value['status'] in ('approved', 'published') else approval != ''
        ):
            raise FlowError('長文Flowの承認記録の形式が不正です')
        passage = value['passage']
    else:
        passage = value
    if not isinstance(passage, dict) or not PUBLIC_REQUIRED <= passage.keys() <= PUBLIC_REQUIRED | PUBLIC_OPTIONAL:
        raise FlowError('長文Flowの原文に未定義の項目が含まれるか必須項目がありません')
    if (
        not isinstance(record_id, str) or not ID.fullmatch(record_id) or passage.get('id') != record_id
        or not isinstance(passage.get('unit_id'), str) or not ID.fullmatch(passage['unit_id'])
        or passage['schema_version'] != '2.0'
        or type(passage['revision']) is not int or not 1 <= passage['revision'] < 2**53
    ):
        raise FlowError('長文FlowのID・版が不正です')
    try:
        payload = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False)
        size = len(payload.encode('utf-8'))
    except (TypeError, ValueError):
        raise FlowError('長文FlowのJSON形式が不正です') from None
    if size > (MAX_ADMIN_BYTES if side == 'admin' else MAX_PASSAGE_BYTES):
        raise FlowError('長文Flowの原文データが容量上限を超えます')
    return passage, payload


def _chunks(payload):
    start = units = 0
    pieces = []
    for offset, char in enumerate(payload):
        size = 2 if ord(char) > 0xFFFF else 1
        if units + size > MAX_CELL_UNITS:
            pieces.append(payload[start:offset])
            start, units = offset, 0
        units += size
    pieces.append(payload[start:])
    return pieces


def _encode(side, record_id, value):
    passage, payload = _content(side, record_id, value)
    parts = _chunks(payload)
    checksum = _digest(payload)
    return [
        [record_id, str(passage['revision']), str(index), str(len(parts)), checksum, part]
        for index, part in enumerate(parts, 1)
    ]


def _decode(side, rows):
    if not isinstance(rows, list) or len(rows) > MAX_ROWS or not rows or rows[0] != list(HEADERS):
        raise FlowError('長文Flow専用タブのヘッダまたは行数が不正です')
    grouped = {}
    positions = {}
    vacancy = []
    for row_number, row in enumerate(rows[1:], 2):
        if not isinstance(row, list):
            raise FlowError('長文Flow専用タブの行形式が不正です')
        if len(row) <= len(HEADERS) and all(cell == '' for cell in row):
            vacancy.append(row_number)
            continue
        if len(row) != len(HEADERS) or not all(isinstance(cell, str) for cell in row):
            raise FlowError('長文Flow専用タブの列形式が不正です')
        record_id, revision, index, count, checksum, data = row
        if (
            not ID.fullmatch(record_id) or not re.fullmatch(r'[1-9][0-9]{0,15}', revision)
            or not re.fullmatch(r'[1-4]', index) or not re.fullmatch(r'[1-4]', count)
            or int(index) > int(count) or not HASH.fullmatch(checksum) or not data
        ):
            raise FlowError('長文Flowの分割行ヘッダが不正です')
        try:
            size = len(data.encode('utf-16-le')) // 2
        except UnicodeEncodeError:
            raise FlowError('長文Flowの分割行に不正な文字があります') from None
        if size > MAX_CELL_UNITS:
            raise FlowError('長文Flowの分割行がセル容量上限を超えます')
        metadata = (revision, int(count), checksum)
        reference, parts = grouped.setdefault(record_id, (metadata, {}))
        if reference != metadata or int(index) in parts:
            raise FlowError('長文Flowのリビジョン混在または分割行の重複があります')
        parts[int(index)] = data
        positions.setdefault(record_id, []).append(row_number)
    if len(grouped) > MAX_PASSAGES:
        raise FlowError('長文Flowの原文数が上限を超えます')
    result = {}
    for record_id, ((revision, count, checksum), parts) in grouped.items():
        if set(parts) != set(range(1, count + 1)):
            raise FlowError('長文Flowの分割行が不足しています')
        payload = ''.join(parts[index] for index in range(1, count + 1))
        if _digest(payload) != checksum:
            raise FlowError('長文Flowの分割行ハッシュが一致しません')
        try:
            value = json.loads(payload, object_pairs_hook=_object, parse_constant=_reject_constant)
        except ValueError:
            raise FlowError('長文Flowの分割JSONを読み取れません') from None
        passage, _ = _content(side, record_id, value)
        if str(passage['revision']) != revision:
            raise FlowError('長文Flowの本文と分割行のリビジョンが一致しません')
        result[record_id] = value
    return result, positions, vacancy


def _body(tab, updates):
    return {
        'valueInputOption': 'RAW',
        'data': [
            {'range': f"'{tab}'!A{number}:F{number}", 'values': [values]}
            for number, values in updates
        ],
    }


def _check_request(body):
    if len(json.dumps(body).encode('ascii')) > MAX_REQUEST_BYTES:
        raise FlowError('長文Flowの書込みが2 MBを超えます。対象単元または教材を分割してください')


class FlowV2Sheets:
    def __init__(self, service, targets):
        self.service = service
        self.targets = targets
        self.identity = _digest(json.dumps([targets.admin_id, ADMIN_TAB, targets.public_id, PUBLIC_TAB]))
        self.lock_keys = tuple(sorted(_digest(value) for value in (targets.admin_id, targets.public_id)))

    def _read(self, side):
        sheet_id, tab = self.targets.endpoint(side)
        try:
            response = self.service.spreadsheets().values().get(
                spreadsheetId=sheet_id, range=f"'{tab}'", valueRenderOption='FORMULA',
                majorDimension='ROWS',
            ).execute(num_retries=0)
        except Exception:
            raise FlowError('長文Flow専用タブを読み取れません') from None
        rows = response.get('values') if isinstance(response, dict) else None
        result, positions, vacancy = _decode(side, rows)
        return result, positions, vacancy, len(rows)

    def read(self, side):
        return self._read(side)[0]

    def _changes(self, side, before, target):
        _, tab = self.targets.endpoint(side)
        if not isinstance(before, dict) or not isinstance(target, dict) or len(target) > MAX_PASSAGES:
            raise FlowError('長文Flowの原文数またはデータ形式が不正です')
        changed = {key for key in before.keys() | target.keys() if before.get(key) != target.get(key)}
        inserted = [row for key in sorted(changed & target.keys()) for row in _encode(side, key, target[key])]
        removed = sum(len(_encode(side, key, before[key])) for key in changed & before.keys())
        planned = inserted + [EMPTY_ROW] * max(0, removed - len(inserted))
        # Using the largest row number yields an upper bound before reading positions.
        _check_request(_body(tab, ((MAX_ROWS, row) for row in planned)))
        return changed, inserted

    def validate_write(self, side, before, target):
        self._changes(side, before, target)

    def write(self, side, before, target):
        changed, inserted = self._changes(side, before, target)
        actual, positions, vacancy, length = self._read(side)
        if actual != before:
            raise FlowError('長文Flowに別の更新があります。差分を確認し直してください')
        if not changed:
            return
        replaced = sorted(number for key in changed for number in positions.get(key, ()))
        available = replaced + vacancy
        available.extend(range(length + 1, length + 1 + max(0, len(inserted) - len(available))))
        if len(inserted) and available[len(inserted) - 1] > MAX_ROWS:
            raise FlowError('長文Flow専用タブの行数上限を超えます')
        updates = dict(zip(available, inserted))
        for number in replaced:
            updates.setdefault(number, EMPTY_ROW)
        sheet_id, tab = self.targets.endpoint(side)
        body = _body(tab, sorted(updates.items()))
        _check_request(body)
        try:
            self.service.spreadsheets().values().batchUpdate(
                spreadsheetId=sheet_id, body=body,
            ).execute(num_retries=0)
        except Exception:
            raise FlowError('長文Flowの書込み結果を確認できません') from None
        if self.read(side) != target:
            raise FlowError('長文Flowの書込み後の照合に失敗しました')
