import copy
import importlib.util
from pathlib import Path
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
