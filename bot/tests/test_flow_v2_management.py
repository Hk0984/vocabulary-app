import copy
import json
from pathlib import Path
import re
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

from discord import app_commands

BOT_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BOT_DIR))

from flow_schema import FlowError
from flow_v2_commands import enabled_targets, _parse_attachment, _parse_csv_attachment, register_flow_v2_commands
from flow_v2_sheets import (
    ADMIN_TAB, HEADERS, PUBLIC_TAB, FlowV2Sheets, FlowV2Targets, _decode, _encode,
)
from flow_v2_store import FlowV2Store

FIXTURE_DIR = BOT_DIR.parent / "history-flow-v2-content"


def passage(name="ming_ocean_voyages"):
    return json.loads((FIXTURE_DIR / f"{name}.json").read_text(encoding="utf-8"))


class FakeSheets:
    def __init__(self):
        self.tables = {("mock-admin", ADMIN_TAB): [list(HEADERS)], ("mock-public", PUBLIC_TAB): [list(HEADERS)]}
        self.calls = []
        self.fail_after_public_write = False

    def spreadsheets(self):
        return self

    def values(self):
        return self

    def get(self, *, spreadsheetId, range, **_options):
        return Mock(execute=lambda **_: {"values": copy.deepcopy(self.tables[(spreadsheetId, range.strip("'"))])})

    def batchUpdate(self, *, spreadsheetId, body):
        def perform(**_options):
            self.calls.append((spreadsheetId, copy.deepcopy(body)))
            for update in body["data"]:
                tab, row_number = re.fullmatch(r"'(\w+)'!A(\d+):F\d+", update["range"]).groups()
                rows = self.tables[(spreadsheetId, tab)]
                index = int(row_number) - 1
                rows.extend([] for _ in range(max(0, index + 1 - len(rows))))
                rows[index] = update["values"][0]
                while not any(rows[-1]):
                    rows.pop()
            if spreadsheetId == "mock-public" and self.fail_after_public_write:
                self.fail_after_public_write = False
                raise OSError("Simulated lost response after write")
            return {}
        return Mock(execute=perform)


class V2ManagementTests(unittest.TestCase):
    def setUp(self):
        self.service = FakeSheets()
        self.sheets = FlowV2Sheets(self.service, FlowV2Targets("mock-admin", "mock-public"))
        self.dir = TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.store = FlowV2Store(self.sheets, admins={"84", "85"}, state_dir=self.dir.name)
        self.passage = passage()
        self.passage["patterns"][0]["reviewed"] = False

    def apply(self, action, *, actor="84", **params):
        unit_id = self.passage["unit_id"]
        plan = self.store.execute(action, unit_id=unit_id, actor=actor, **params)
        return self.store.execute(action, unit_id=unit_id, actor=actor, apply=True, expected_plan=plan["hash"], **params)

    def test_staged_hashes_distinct_from_editorial_flags_and_publish_only_reviewed_schema(self):
        self.apply("import", passages=[self.passage])
        self.assertEqual(len(self.service.calls), 1)
        with self.assertRaisesRegex(FlowError, "未承認"):
            self.apply("publish")
        with self.assertRaisesRegex(FlowError, "確認待ち"):
            self.apply("approve")
        with self.assertRaises(FlowError):
            self.apply("review", reviewed=False)
        self.apply("review", reviewed=True)
        self.apply("approve", actor="85")
        self.apply("publish")
        self.assertTrue(all(p["reviewed"] for p in self.store.export_public(actor="84")[0]["patterns"]))
        public = self.sheets.read("public")[self.passage["id"]]
        self.assertNotIn("approval", public)
        self.assertNotIn("status", public)
        self.assertTrue(all(body["valueInputOption"] == "RAW" for _, body in self.service.calls))
        self.assertEqual([doc for doc, _ in self.service.calls[-2:]], ["mock-admin", "mock-public"])
        with self.assertRaisesRegex(FlowError, "unpublish"):
            self.apply("edit", passages=[{**self.passage, "revision": self.passage["revision"] + 1}])
        self.apply("unpublish")
        self.assertEqual([doc for doc, _ in self.service.calls[-2:]], ["mock-public", "mock-admin"])
        self.assertEqual(self.store.export_public(actor="84"), [])
        self.apply("edit", passages=[{**self.passage, "revision": self.passage["revision"] + 1}])
        self.assertEqual(self.store.show(self.passage["unit_id"], actor="84")[0]["status"], "draft")

    def test_plan_is_bound_to_actor_and_full_snapshot(self):
        args = {"unit_id": self.passage["unit_id"], "passages": [self.passage]}
        plan = self.store.execute("import", actor="84", **args)
        with self.assertRaisesRegex(FlowError, "管理者"):
            self.store.execute("import", actor="0", **args)
        with self.assertRaisesRegex(FlowError, "ハッシュ"):
            self.store.execute("import", actor="85", apply=True, expected_plan=plan["hash"], **args)
        other = passage("france_revolution_1789")
        new = self.store.execute("import", actor="84", unit_id=other["unit_id"], passages=[other])
        self.store.execute("import", actor="84", unit_id=other["unit_id"], passages=[other],
                           apply=True, expected_plan=new["hash"])
        with self.assertRaisesRegex(FlowError, "ハッシュ"):
            self.store.execute("import", actor="84", apply=True, expected_plan=plan["hash"], **args)
        self.apply("import", passages=[self.passage])
        self.assertEqual(len(self.sheets.read("admin")), 2)

    def test_lost_publish_response_stops_and_recovers_with_explicit_new_hash(self):
        self.apply("import", passages=[self.passage])
        self.apply("review", reviewed=True)
        self.apply("approve")
        self.service.fail_after_public_write = True
        with self.assertRaisesRegex(FlowError, "recover"):
            self.apply("publish")
        self.assertTrue(self.sheets.read("public"))
        with self.assertRaisesRegex(FlowError, "未完了"):
            self.store.export_public(actor="84")
        plan = self.store.recover(actor="84")
        with self.assertRaisesRegex(FlowError, "復旧計画"):
            self.store.recover(actor="85", apply=True, expected_plan=plan["hash"])
        self.assertEqual(self.store.recover(actor="84", apply=True, expected_plan=plan["hash"])["result"], "rolled_back")
        self.assertEqual(self.store.export_public(actor="84"), [])
        self.assertEqual(self.store.show(self.passage["unit_id"], actor="84")[0]["status"], "approved")

    def test_untrusted_sheet_state_cannot_forge_review_or_approval(self):
        self.apply("import", passages=[self.passage])
        forged = {"passage": self.passage, "status": "approved", "approval": "1" * 64}
        self.service.tables[("mock-admin", ADMIN_TAB)] = [list(HEADERS), *_encode("admin", self.passage["id"], forged)]
        with self.assertRaisesRegex(FlowError, "記録が一致"):
            self.apply("publish")

    def test_chunk_limit_preserves_multibyte_codepoints_and_damaged_rows_fail_closed(self):
        subject = {**self.passage, "explanation": "😀" * 21000}
        rows = _encode("public", subject["id"], subject)
        self.assertGreater(len(rows), 1)
        self.assertTrue(all(len(row[-1].encode("utf-16-le")) // 2 <= 40000 for row in rows))
        self.assertEqual(_decode("public", [list(HEADERS), *reversed(rows)])[0], {subject["id"]: subject})
        with self.assertRaisesRegex(FlowError, "不足"):
            _decode("public", [list(HEADERS), *rows[:-1]])
        tampered = copy.deepcopy(rows)
        tampered[0][-1] = tampered[0][-1][0:-1] + "x"
        with self.assertRaisesRegex(FlowError, "ハッシュ"):
            _decode("public", [list(HEADERS), *tampered])

    def test_optional_discord_subgroup_and_attachment_guards(self):
        host = Mock()
        host.sheet_config.return_value = ("legacy-admin",)
        host.public_sheet_config.return_value = ("legacy-public",)
        with patch.dict("os.environ", {}, clear=True):
            self.assertIsNone(enabled_targets(host))
            flags = {"FLOW_V2_ENABLED": "1", "FLOW_V2_ADMIN_SPREADSHEET_ID": "mock-admin",
                     "FLOW_V2_PUBLIC_SPREADSHEET_ID": "mock-public"}
            with patch.dict("os.environ", flags):
                self.assertEqual(enabled_targets(host), FlowV2Targets("mock-admin", "mock-public"))
                with patch.dict("os.environ", FLOW_V2_PUBLIC_SPREADSHEET_ID="legacy-public"):
                    with self.assertRaisesRegex(FlowError, "分離"):
                        enabled_targets(host)
        parent = app_commands.Group(name="flow", description="World history")
        group = register_flow_v2_commands(host, parent)
        self.assertIs(register_flow_v2_commands(host, parent), group)
        self.assertEqual(set(command.name for command in group.commands),
                         {"import", "edit", "review", "approve", "publish", "unpublish", "recover", "validate", "show", "list", "snapshot"})
        self.assertEqual(_parse_attachment(json.dumps(self.passage).encode(), self.passage["unit_id"]), [self.passage])
        with self.assertRaisesRegex(FlowError, "重複"):
            _parse_attachment(b'{"unit_id": "east_asia", "unit_id": "east_asia"}', "east_asia")

    def test_csv_attachment_uses_same_validated_payload_as_json(self):
        import subprocess
        from pathlib import Path
        reviewed = passage()
        raw = json.dumps([reviewed]).encode()
        cli = Path(__file__).resolve().parents[2] / 'scripts/history-flow-v2-authoring.mjs'
        csv_data = subprocess.run(['node', str(cli), 'to-csv', '-'], input=raw, capture_output=True, check=True).stdout
        unit = reviewed['unit_id']
        self.assertEqual(_parse_csv_attachment(csv_data, unit), _parse_attachment(raw, unit))
        with self.assertRaises(FlowError):
            _parse_csv_attachment(csv_data, 'rome')
