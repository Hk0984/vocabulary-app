"""Content-bound management transactions for long-form history passages."""

import copy
import json
import os
import re
import tempfile
import uuid
from contextlib import ExitStack, contextmanager
from datetime import datetime, timezone
from pathlib import Path

from flow_schema import FlowError
from flow_store import digest
from flow_v2_validate import validate_passages
from instance_lock import acquire_instance_lock, release_instance_lock


CONTENT_ID = re.compile(r'[a-z][a-z0-9_-]{0,63}\Z')
HASH = re.compile(r'[0-9a-f]{64}\Z')
STATES = {'draft', 'reviewed', 'approved', 'published'}
SIDES = ('admin', 'public')


def valid_id(value):
    return isinstance(value, str) and CONTENT_ID.fullmatch(value) is not None


def require(condition, message):
    if not condition:
        raise FlowError(message)


def reconcile(tables, decisions):
    admin, public = tables['admin'], tables['public']
    expected = {}
    decided = set()
    for passage_id, record in admin.items():
        require(isinstance(record, dict) and set(record) == {'passage', 'status', 'approval'},
                '長文の管理レコードに不明な項目があります')
        passage, status = record['passage'], record['status']
        require(valid_id(passage_id) and isinstance(passage, dict) and passage.get('id') == passage_id
                and valid_id(passage.get('unit_id')) and type(passage.get('revision')) is int
                and 1 <= passage['revision'] <= 2**53 - 1 and isinstance(status, str) and status in STATES,
                '長文の管理レコードのID・単元・リビジョン・状態が不正です')
        if status == 'draft':
            require(record['approval'] == '', '下書きに承認が記録されています')
            continue
        decided.add(passage_id)
        content = digest(passage)
        decision = decisions.get(passage_id)
        needs_approval = status in {'approved', 'published'}
        decision_fields = {'content', 'reviewer', 'approver'} if needs_approval else {'content', 'reviewer'}
        require(isinstance(decision, dict) and set(decision) == decision_fields
                and decision['content'] == content
                and all(isinstance(decision[key], str) and decision[key] for key in decision_fields - {'content'})
                and record['approval'] == (content if needs_approval else ''),
                '長文の管理データとローカルのレビュー・承認記録が一致しません')
        if status == 'published':
            expected[passage_id] = passage
    require(set(decisions) == decided, '長文の管理データとローカルのレビュー・承認記録が一致しません')
    require(public == expected, '長文の管理publishedと公開データが一致しません')


class FlowV2Store:
    def __init__(self, storage, *, admins, state_dir=None, validator=validate_passages):
        self.storage = storage
        self.admins = frozenset(str(actor) for actor in admins)
        self.validator = validator
        self.identity = storage.identity
        self.lock_keys = tuple(sorted(set(storage.lock_keys)))
        require(isinstance(self.identity, str) and HASH.fullmatch(self.identity) and len(self.lock_keys) == 2
                and all(isinstance(key, str) and HASH.fullmatch(key) for key in self.lock_keys),
                '長文の管理・公開接続先の識別情報が不正です')
        self.root = Path(state_dir or Path(__file__).resolve().parents[1] / 'local-history' / 'flow-v2')
        self.directory = self.root / self.identity
        self.pending = self.directory / 'pending.json'
        self.decisions = self.directory / 'decisions.json'

    def _authorized(self, actor):
        actor = str(actor)
        require(actor in self.admins and actor, '管理者だけが長文の管理コマンドを使えます')
        return actor

    @contextmanager
    def locked(self):
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.directory.mkdir(mode=0o700, exist_ok=True)
        with ExitStack() as locks:
            for key in self.lock_keys:
                handle = acquire_instance_lock(self.root / (key + '.lock'))
                locks.callback(release_instance_lock, handle)
            yield

    def _read_tables(self):
        return {side: self.storage.read(side) for side in SIDES}

    def _load_decisions(self):
        decisions = json.loads(self.decisions.read_text(encoding='utf-8')) if self.decisions.exists() else {}
        require(isinstance(decisions, dict), '長文のローカル判断記録が不正です')
        return decisions

    def _current(self):
        require(not self.pending.exists(), '未完了の長文操作があります。recoverで照合してください')
        tables = self._read_tables()
        decisions = self._load_decisions()
        reconcile(tables, decisions)
        return tables, decisions

    def _validate(self, passages, *, drafts):
        # The bridge has a separate byte bound. Split large catalogs without losing global ID checks,
        # which take place against the full map before any publication or write.
        for start in range(0, len(passages), 16):
            try:
                self.validator(passages[start:start + 16], drafts=drafts)
            except ValueError as error:
                raise FlowError(f'長文の構造検証に失敗しました（{start + 1}件目以降）') from error

    @staticmethod
    def _targets(admin, unit_id, ids):
        require(valid_id(unit_id), '長文の単元IDが不正です')
        if ids is None:
            return sorted(key for key, item in admin.items() if item['passage']['unit_id'] == unit_id)
        require(isinstance(ids, list) and ids and all(valid_id(key) for key in ids)
                and len(set(ids)) == len(ids), '長文の対象IDが不正か重複しています')
        require(all(key in admin and admin[key]['passage']['unit_id'] == unit_id for key in ids),
                '指定した単元に対象の長文がありません')
        return sorted(ids)

    def show(self, unit_id, *, actor, ids=None):
        self._authorized(actor)
        with self.locked():
            tables, _ = self._current()
            admin = tables['admin']
            return [admin[key] for key in self._targets(admin, unit_id, ids)]

    def export_public(self, *, actor, unit_id=None):
        self._authorized(actor)
        require(unit_id is None or valid_id(unit_id), '長文の単元IDが不正です')
        with self.locked():
            tables, _ = self._current()
            passages = [passage for _, passage in sorted(tables['public'].items())
                        if unit_id is None or passage['unit_id'] == unit_id]
            self._validate(passages, drafts=False)
            return passages

    def export_release_snapshot(self, *, actor):
        """Capture the full public view and its reconciled approval receipts."""
        self._authorized(actor)
        with self.locked():
            tables, decisions = self._current()
            passages = [passage for _, passage in sorted(tables['public'].items())]
            self._validate(passages, drafts=False)
            return {
                'schema_version': '1.0',
                'passages': copy.deepcopy(passages),
                'publication': [
                    {'id': p['id'], 'revision': p['revision'], 'status': 'published',
                     'sha256': decisions[p['id']]['content']}
                    for p in passages
                ],
            }

    def _ingest(self, admin, decisions, action, unit_id, passages):
        require(isinstance(passages, list) and 1 <= len(passages) <= 500, '長文原文を1〜500件指定してください')
        require(all(isinstance(passage, dict) and passage.get('unit_id') == unit_id
                    and valid_id(passage.get('id')) for passage in passages), '原文の単元IDが指定単元と一致しません')
        require(len({passage['id'] for passage in passages}) == len(passages), '原文IDが重複しています')
        self._validate(passages, drafts=True)
        for passage in passages:
            passage_id = passage['id']
            old = admin.get(passage_id)
            if old and old['passage'] == passage:
                continue
            if action == 'import':
                require(old is None, '登録済みの原文IDです。改訂にはeditを使ってください')
            else:
                require(old is not None and old['passage']['unit_id'] == unit_id, '指定した単元に編集対象がありません')
                require(old['status'] != 'published', '公開中の版は編集前にunpublishで取り消してください')
                require(passage['revision'] == old['passage']['revision'] + 1, '編集時はリビジョンを1増やしてください')
            admin[passage_id] = {'passage': copy.deepcopy(passage), 'status': 'draft', 'approval': ''}
            decisions.pop(passage_id, None)
        require(len(admin) <= 500, '長文の登録上限は500原文です')

    def _transition(self, admin, decisions, action, actor, targets, reviewed):
        if action == 'review':
            require(reviewed is True, '史実・出典・正答と全パターンを確認してからreviewしてください')
            drafts = [admin[key]['passage'] for key in targets if admin[key]['status'] == 'draft']
            self._validate([
                {**passage, 'patterns': [{**pattern, 'reviewed': True} for pattern in passage['patterns']]}
                for passage in drafts
            ], drafts=False)
            for passage in drafts:
                for pattern in passage['patterns']:
                    pattern['reviewed'] = True
                admin[passage['id']]['status'] = 'reviewed'
                decisions[passage['id']] = {'content': digest(passage), 'reviewer': actor}
        elif action == 'approve':
            require(all(admin[key]['status'] != 'draft' for key in targets),
                    '確認待ちの原文は承認できません')
            for key in targets:
                record = admin[key]
                if record['status'] == 'reviewed':
                    decisions[key]['approver'] = actor
                    record.update(status='approved', approval=decisions[key]['content'])
        elif action == 'publish':
            require(all(admin[key]['status'] in {'approved', 'published'} for key in targets),
                    '未承認の原文が含まれるため公開できません')
            self._validate([admin[key]['passage'] for key in targets], drafts=False)
            for key in targets:
                admin[key]['status'] = 'published'
        else:
            for key in targets:
                if admin[key]['status'] == 'published':
                    admin[key]['status'] = 'approved'

    @staticmethod
    def _save(path, value):
        descriptor, tmp_name = tempfile.mkstemp(prefix=path.stem + '-', dir=path.parent)
        tmp = Path(tmp_name)
        try:
            with os.fdopen(descriptor, 'w', encoding='utf-8') as stream:
                json.dump(value, stream, ensure_ascii=False, separators=(',', ':'))
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(tmp, path)
            FlowV2Store._sync_dir(path.parent)
        finally:
            tmp.unlink(missing_ok=True)

    @staticmethod
    def _sync_dir(directory):
        if os.name != 'nt':
            descriptor = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(descriptor)
            finally:
                os.close(descriptor)

    def _log(self, actor, plan, state):
        event = {'time': datetime.now(timezone.utc).isoformat(), 'actor': actor, 'action': plan['action'],
                 'hash': plan['hash'], 'unit_id': plan['unit_id'], 'state': state,
                 'ids': [item['id'] for item in plan['changes']]}
        descriptor = os.open(self.directory / 'audit.jsonl', os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        with os.fdopen(descriptor, 'a', encoding='utf-8') as stream:
            stream.write(json.dumps(event, ensure_ascii=False) + '\n')
            stream.flush()
            os.fsync(stream.fileno())

    @staticmethod
    def _summary(before, after):
        def info(record):
            return {'revision': record['passage']['revision'], 'status': record['status'],
                    'content_hash': digest(record['passage'])} if record else None

        changes = []
        for key in sorted(before.keys() | after.keys()):
            old, new = before.get(key), after.get(key)
            if old == new:
                continue
            old_passage = old['passage'] if old else {}
            changes.append({
                'id': key, 'before': info(old), 'after': info(new),
                'fields': sorted(name for name in new['passage'].keys() | old_passage.keys()
                                 if new['passage'].get(name) != old_passage.get(name))
            })
        return changes

    def _preflight(self, before, after):
        for side in SIDES:
            if before[side] != after[side]:
                self.storage.validate_write(side, before[side], after[side])

    def _write_tables(self, start, target):
        # Revoke removed rows before dropping the management publication state.
        # Additions (including restoration during rollback) follow the management state.
        order = ('public', 'admin') if start['public'].keys() - target['public'].keys() else SIDES
        current = dict(start)
        for side in order:
            if current[side] != target[side]:
                require(self._read_tables() == current, '書込み直前にシートが変更されました')
                self.storage.write(side, current[side], target[side])
                current[side] = target[side]
        require(self._read_tables() == target, '長文データの読戻し結果が一致しません')

    def execute(self, action, *, actor, unit_id, ids=None, passages=None, reviewed=False, apply=False, expected_plan=''):
        actor = self._authorized(actor)
        require(action in {'import', 'edit', 'review', 'approve', 'publish', 'unpublish'}, '長文の管理操作が不正です')
        require(valid_id(unit_id), '長文の単元IDが不正です')
        with self.locked():
            before, decisions_before = self._current()
            admin = copy.deepcopy(before['admin'])
            decisions = copy.deepcopy(decisions_before)
            if action in {'import', 'edit'}:
                require(ids is None, '登録・編集するIDは原文データで指定してください')
                self._ingest(admin, decisions, action, unit_id, passages)
            else:
                require(passages is None, 'この操作では原文データを指定できません')
                targets = self._targets(admin, unit_id, ids)
                require(targets, '指定した単元に対象の長文がありません')
                self._transition(admin, decisions, action, actor, targets, reviewed)
            after = {'admin': admin, 'public': {key: row['passage'] for key, row in admin.items() if row['status'] == 'published'}}
            reconcile(after, decisions)
            self._preflight(before, after)
            self._preflight(after, before)
            plan = {'action': action, 'actor': actor, 'unit_id': unit_id, 'environment': self.identity,
                    'before': digest([before, decisions_before]), 'after': digest([after, decisions]),
                    'changes': self._summary(before['admin'], admin)}
            plan['hash'] = digest(plan)
            if not apply:
                return plan
            require(expected_plan == plan['hash'], '長文の計画ハッシュが一致しません。差分を再確認してください')
            if before == after and decisions_before == decisions:
                return {**plan, 'result': 'unchanged'}
            transaction = {'plan': plan, 'before': before, 'after': after,
                           'decisions_before': decisions_before, 'decisions_after': decisions}
            self._save(self.directory / (uuid.uuid4().hex + '.backup.json'), transaction)
            self._log(actor, plan, 'intent')
            self._save(self.pending, transaction)
            try:
                self._write_tables(before, after)
                self._save(self.decisions, decisions)
                self._log(actor, plan, 'complete')
                self.pending.unlink()
                self._sync_dir(self.directory)
            except Exception:
                try:
                    self._log(actor, plan, 'incomplete')
                except OSError:
                    pass
                raise FlowError('長文の書込み結果を確定できません。追加変更を停止しrecoverで照合してください') from None
            return {**plan, 'result': 'complete'}

    def recover(self, *, actor, apply=False, expected_plan=''):
        actor = self._authorized(actor)
        with self.locked():
            require(self.pending.exists(), '長文の復旧対象はありません')
            transaction = json.loads(self.pending.read_text(encoding='utf-8'))
            before, after = transaction['before'], transaction['after']
            decisions_before, decisions_after = transaction['decisions_before'], transaction['decisions_after']
            planned = transaction['plan']
            require(planned['environment'] == self.identity and planned['before'] == digest([before, decisions_before])
                    and planned['after'] == digest([after, decisions_after])
                    and planned['hash'] == digest({key: value for key, value in planned.items() if key != 'hash'}),
                    '長文の復旧ジャーナルが計画と一致しません')
            reconcile(before, decisions_before)
            reconcile(after, decisions_after)
            current, decisions = self._read_tables(), self._load_decisions()
            require(all(current[side] in (before[side], after[side]) for side in SIDES)
                    and decisions in (decisions_before, decisions_after),
                    '長文に未知の変更があります。自動復旧を停止しました')
            self._preflight(current, before)
            plan = {'action': 'rollback', 'actor': actor, 'unit_id': planned['unit_id'],
                    'transaction': planned['hash'], 'changes': planned['changes']}
            plan['hash'] = digest([self.identity, current, decisions, plan])
            if not apply:
                return plan
            require(expected_plan == plan['hash'], '長文の復旧計画が変わりました。差分を再確認してください')
            self._log(actor, plan, 'intent')
            try:
                self._write_tables(current, before)
                self._save(self.decisions, decisions_before)
                self._log(actor, plan, 'complete')
                self.pending.unlink()
                self._sync_dir(self.directory)
            except Exception:
                raise FlowError('長文の復旧結果を確定できません。追加変更を停止しました') from None
            return {**plan, 'result': 'rolled_back'}
