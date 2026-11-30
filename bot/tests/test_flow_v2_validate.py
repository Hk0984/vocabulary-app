import copy
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

BOT_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BOT_DIR))

from flow_v2_validate import FlowV2ValidationError, validate_passages


class FlowV2ValidationTests(unittest.TestCase):
    def setUp(self):
        source = BOT_DIR.parent / "history-flow-v2-content" / "ming_ocean_voyages.json"
        self.passage = json.loads(source.read_text(encoding="utf-8"))

    def test_uses_authoring_schema_for_drafts_and_published_payloads(self):
        validate_passages([self.passage])
        draft = copy.deepcopy(self.passage)
        draft["patterns"][0]["reviewed"] = False
        validate_passages([draft], drafts=True)
        self.assertIs(draft["patterns"][0]["reviewed"], False)
        with self.assertRaisesRegex(FlowV2ValidationError, "確認状態"):
            validate_passages([draft])

    def test_rejects_duplicates_and_unknown_fields(self):
        with self.assertRaisesRegex(FlowV2ValidationError, "重複"):
            validate_passages([self.passage, self.passage])
        with self.assertRaisesRegex(FlowV2ValidationError, "未定義"):
            validate_passages([{**self.passage, "review_notes": "internal only"}])

    @patch("flow_v2_validate.subprocess.run", side_effect=FileNotFoundError)
    def test_clear_error_if_node_is_unavailable(self, _run):
        with self.assertRaisesRegex(FlowV2ValidationError, "起動できません"):
            validate_passages([self.passage])
