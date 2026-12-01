import copy
import importlib.util
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

path = Path(__file__).resolve().parents[2] / 'scripts/check-history-flow-v2-test.py'
spec = importlib.util.spec_from_file_location('c4_test_preflight', path)
preflight = importlib.util.module_from_spec(spec)
spec.loader.exec_module(preflight)

PROFILE = {
    'test': {
        'sheets': ['test-admin-id', 'test-public-id'], 'firebase_project': 'demo-vocab-app-security',
        'discord': {'bot_id': '111111111111111111', 'guild_id': '222222222222222222'},
        'preview_origin': 'https://preview.example.test',
    },
    'production': {
        'sheets': ['prod-admin-id', 'prod-public-id'], 'firebase_projects': ['prod-project'],
        'discord': {'bot_ids': ['333333333333333333'], 'guild_ids': ['444444444444444444']},
        'preview_origins': ['https://prod.example.test'],
    },
}


class HistoryTestPreflightTests(unittest.TestCase):
    def test_accepts_only_a_complete_separate_profile(self):
        preflight.check(copy.deepcopy(PROFILE))
        with self.assertRaises(ValueError):
            preflight.check({'test': PROFILE['test']})

    def test_rejects_collisions_and_insecure_origins(self):
        for key, value in [
            ('sheets', ['test-admin-id', 'prod-public-id']), ('firebase_project', 'prod-project'),
            ('preview_origin', 'http://preview.example.test'), ('preview_origin', 'https://HK0984.github.io'),
            ('discord', {'bot_id': '333333333333333333', 'guild_id': '222222222222222222'}),
        ]:
            profile = copy.deepcopy(PROFILE)
            profile['test'][key] = value
            with self.subTest(key=key), self.assertRaises(ValueError):
                preflight.check(profile)

    def test_bot_shell_rejects_mismatched_or_indeterminate_targets(self):
        variables = {
            'FLOW_V2_ENABLED': '1', 'FLOW_V2_ADMIN_SPREADSHEET_ID': 'test-admin-id',
            'FLOW_V2_PUBLIC_SPREADSHEET_ID': 'test-public-id', 'GOOGLE_SHEETS_SPREADSHEET_ID': 'test-quiz-admin',
            'PUBLIC_QUESTIONS_SPREADSHEET_ID': 'test-quiz-public', 'DISCORD_GUILD_ID': '222222222222222222',
            'ADMIN_USER_IDS': '999999999999999999',
        }
        preflight.check_bot_targets(PROFILE, variables)
        for change in (
            {'FLOW_V2_ADMIN_SPREADSHEET_ID': 'test-public-id'},
            {'GOOGLE_SHEETS_SPREADSHEET_ID': 'prod-admin-id'},
            {'PUBLIC_QUESTIONS_SPREADSHEET_ID': None},
            {'DISCORD_GUILD_ID': '444444444444444444'},
            {'HISTORY_ENVIRONMENT': 'legacy'}, {'FLOW_PUBLIC_SHEET_NAME': 'old'},
            {'ADMIN_USER_IDS': ''},
        ):
            with self.subTest(tuple(change)), self.assertRaises(ValueError):
                preflight.check_bot_targets(PROFILE, {**variables, **change})

    def test_configured_quiz_and_legacy_targets_must_match_preflight_inventory(self):
        profile = copy.deepcopy(PROFILE)
        test = profile['test']
        test['qa_sheets'] = ['test-quiz-admin', 'test-quiz-public']
        test['legacy_flow_sheets'] = ['test-oldflow-admin', 'test-oldflow-public']
        preflight.check(profile)
        with TemporaryDirectory() as folder:
            config = Path(folder) / 'routing.json'
            config.write_text(json.dumps({'schema_version': '1.0', 'legacy_spreadsheet_ids': ['prod-admin-id', 'prod-public-id'],
                'environments': {'test': {'management_spreadsheet_id': test['qa_sheets'][0],
                    'management_sheet_name': 'history_questions', 'public_spreadsheet_id': test['qa_sheets'][1],
                    'public_sheet_name': 'history_questions', 'id_prefix': 'hv1_test_', 'review_file': 'test-approvals.json'}}}))
            variables = {'FLOW_V2_ENABLED': '1', 'FLOW_V2_ADMIN_SPREADSHEET_ID': test['sheets'][0],
                'FLOW_V2_PUBLIC_SPREADSHEET_ID': test['sheets'][1], 'FLOW_ADMIN_SPREADSHEET_ID': test['legacy_flow_sheets'][0],
                'FLOW_PUBLIC_SPREADSHEET_ID': test['legacy_flow_sheets'][1], 'FLOW_ADMIN_SHEET_NAME': 'history_flow_admin',
                'FLOW_PUBLIC_SHEET_NAME': 'history_flow_public', 'HISTORY_ENVIRONMENT_FILE': str(config),
                'HISTORY_ENVIRONMENT': 'test', 'DISCORD_GUILD_ID': test['discord']['guild_id'], 'ADMIN_USER_IDS': '999999999999999999'}
            preflight.check_bot_targets(profile, variables)
            with self.assertRaises(ValueError):
                preflight.check_bot_targets(profile, {**variables, 'FLOW_PUBLIC_SPREADSHEET_ID': 'prod-public-id'})
            with self.assertRaises(ValueError):
                preflight.check_bot_targets(profile, {**variables, 'GOOGLE_SHEETS_SPREADSHEET_ID': 'prod-admin-id'})
            test['qa_sheets'].reverse()
            with self.assertRaises(ValueError):
                preflight.check_bot_targets(profile, variables)
