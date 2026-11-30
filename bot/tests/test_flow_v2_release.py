import copy
import importlib.util
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from time import perf_counter
import unittest
from unittest.mock import patch

from test_flow_v2_management import FakeSheets, passage
from flow_schema import FlowError
from flow_store import digest
from flow_v2_sheets import FlowV2Sheets, FlowV2Targets
from flow_v2_store import FlowV2Store

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location('prepare_flow_v2', ROOT / 'scripts/prepare-history-flow-v2.py')
release = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(release)


class FlowV2ReleaseTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.output = self.root / 'review'
        self.fake = FakeSheets()
        self.sheets = FlowV2Sheets(self.fake, FlowV2Targets('mock-admin', 'mock-public'))
        self.store = FlowV2Store(self.sheets, admins={'84'}, state_dir=self.root / 'state')

    def apply(self, action, unit, **options):
        plan = self.store.execute(action, actor='84', unit_id=unit, **options)
        self.store.execute(action, actor='84', unit_id=unit, apply=True, expected_plan=plan['hash'], **options)

    def test_mock_sheets_capture_excludes_draft_approved_and_revoked_and_builds_full_assets(self):
        ming = passage()
        ming['revision'] += 1
        ming['title'] += '（テスト版）'
        new = {**passage(), 'id': 'test_new_passage'}
        revoked = {**passage(), 'id': 'test_revoked'}
        approved = {**passage(), 'id': 'test_approved'}
        draft = {**passage(), 'id': 'test_draft'}
        candidates = [ming, new, revoked, approved, draft]
        unit = ming['unit_id']
        self.apply('import', unit, passages=candidates)
        self.apply('review', unit, reviewed=True, ids=[p['id'] for p in candidates[:-1]])
        self.apply('approve', unit, ids=[p['id'] for p in candidates[:-1]])
        self.apply('publish', unit, ids=[p['id'] for p in candidates[:-2]])
        self.apply('unpublish', unit, ids=[revoked['id']])
        with self.assertRaises(FlowError):
            self.store.export_release_snapshot(actor='other')
        snapshot = self.store.export_release_snapshot(actor='84')
        self.assertEqual({p['id'] for p in snapshot['passages']}, {ming['id'], new['id']})
        self.assertNotIn('mock-admin', json.dumps(snapshot))
        diff = release.prepare(snapshot, ROOT, self.output)
        self.assertEqual([p['id'] for p in diff['changed']], [ming['id']])
        self.assertEqual([p['id'] for p in diff['added']], [new['id']])
        self.assertEqual(len(diff['removed']), 14)
        passages = release.baseline_passages(self.output)
        self.assertEqual(passages, {ming['id']: ming, new['id']: new})
        run = ['--input-type=module', '-e', """
            import {buildWeb} from './scripts/build-web.mjs';
            await buildWeb({ historyFlowReviewAssets: process.argv[1], outputDir: process.argv[2] });
        """, str(self.output), str(self.root / 'web')]
        release.run_node(run)
        web = self.root / 'web'
        self.assertFalse((web / 'review-diff.json').exists())
        self.assertFalse((web / 'review-integrity.json').exists())
        self.assertFalse((web / release.CONTENT / 'test_revoked.json').exists())
        revised = self.output / release.CONTENT / 'test_new_passage.json'
        revised.write_bytes(revised.read_bytes() + b' ')
        with self.assertRaises(ValueError):
            release.run_node([*run[:-1], str(self.root / 'failed-build')])
        self.assertFalse((self.root / 'failed-build').exists())

    def from_passages(self, *items):
        return {'schema_version': '1.0', 'passages': list(items),
                'publication': [{'id': p['id'], 'revision': p['revision'],
                                 'status': 'published', 'sha256': digest(p)} for p in items]}

    def test_receipt_and_same_revision_collisions_rejected(self):
        old = passage()
        snapshot = self.from_passages(old)
        for change in [{'status': 'approved'}, {'revision': old['revision'] + 1}, {'sha256': '0' * 64}]:
            invalid = copy.deepcopy(snapshot)
            invalid['publication'][0].update(change)
            with self.assertRaises(ValueError):
                release.prepare(invalid, ROOT, self.output)
        with self.assertRaisesRegex(ValueError, '衝突'):
            release.prepare(self.from_passages({**old, 'title': '変更'}), ROOT, self.output)
        self.assertFalse(self.output.exists())

    def test_optional_public_question_reconciliation_rejects_unknown_links(self):
        item = passage()
        snapshot = self.from_passages(item)
        with self.assertRaisesRegex(ValueError, '照合できない'):
            release.prepare(snapshot, ROOT, self.output, public_question_ids=set())
        self.assertFalse(self.output.exists())

    def test_failure_keeps_previous_directory_and_does_not_publish_partial_output(self):
        old = passage()
        altered = {**old, 'revision': old['revision'] + 1}
        self.output.mkdir()
        marker = self.output / 'keep'
        marker.write_text('unchanged')
        with self.assertRaises(ValueError):
            release.prepare(self.from_passages(altered), ROOT, self.output)
        self.assertEqual(marker.read_text(), 'unchanged')
        candidate = self.root / 'retry'
        with patch.object(release.os, 'rename', side_effect=OSError('interrupted')):
            with self.assertRaises(OSError):
                release.prepare(self.from_passages(altered), ROOT, candidate)
        self.assertFalse(candidate.exists())
        self.assertEqual(list(self.root.glob('.flow-v2-review-*')), [])

    def test_a_suspect_credential_never_leaves_the_staging_directory(self):
        suspect = {**passage(), 'id': 'test_marker', 'explanation': '-----BEGIN PRIVATE KEY-----'}
        with self.assertRaisesRegex(ValueError, '検証に失敗'):
            release.prepare(self.from_passages(suspect), ROOT, self.output)
        self.assertFalse(self.output.exists())

    def test_unreadable_sheets_fail_before_snapshot(self):
        with patch.object(self.sheets, 'read', side_effect=FlowError('network')):
            with self.assertRaisesRegex(FlowError, 'network'):
                self.store.export_release_snapshot(actor='84')

    def test_500_passages_6000_candidates_and_2500_patterns_fit_full_projection(self):
        template = passage()
        template.pop('relationships', None)
        template.pop('timeline', None)
        template.pop('history_question_ids', None)
        template.pop('knowledge_ids', None)
        template['title'] = '架空の容量検証'
        template['explanation'] = '架空の検証専用データです。'
        template['body'] = '。'.join('架空の空欄{{fake_' + str(index) + '}}' for index in range(12)) + '。'
        template['blanks'] = [
            {'id': f'fake_{index}', 'answer': f'架空の回答{index}', 'aliases': [], 'distractors': [],
             'explanation': '架空の検証用解説。', 'formats': ['text'], 'attribute': 'concept/term', 'difficulty': 'basic'}
            for index in range(12)
        ]
        template['patterns'] = [
            {'id': f'example_{index}', 'difficulty': 'basic', 'reviewed': True,
             'slots': [{'blank_id': f'fake_{slot}', 'format': 'text'} for slot in (index, index + 5)]}
            for index in range(5)
        ]
        samples = [{**template, 'id': f'test_volume_{index}'} for index in range(500)]
        started = perf_counter()
        release.prepare(self.from_passages(*samples), ROOT, self.output)
        catalog_bytes = (self.output / release.CATALOG).stat().st_size
        self.assertLess(catalog_bytes, 512 * 1024)
        self.assertEqual(len(list((self.output / release.CONTENT).iterdir())), 500)
        print(f'Synthetic projection: 500 passages / 2,500 patterns, {catalog_bytes} B catalog, '
              f'{perf_counter() - started:.2f} s')
        with self.assertRaises(ValueError):
            release.publication(self.from_passages(*samples, {**template, 'id': 'test_volume_extra'}))
