"""Run the same offline validation used by the web build and authoring CLI."""
import json
from pathlib import Path
import subprocess

_REPO_ROOT = Path(__file__).resolve().parent.parent
_CLI = _REPO_ROOT / "scripts" / "history-flow-v2-authoring.mjs"
_INPUT_LIMIT = 10_000_000


class FlowV2ValidationError(ValueError):
    pass


def _run(command, payload):
    try:
        return subprocess.run(
            ["node", str(_CLI), command, "-"], input=payload, capture_output=True,
            cwd=_REPO_ROOT, timeout=30, check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        raise FlowV2ValidationError("長文教材の検証器を起動できません。") from error


def read_draft_csv(payload):
    if not isinstance(payload, bytes) or not 0 < len(payload) <= _INPUT_LIMIT:
        raise FlowV2ValidationError("長文CSVのサイズが不正です。")
    result = _run("from-csv-draft", payload)
    if result.returncode:
        raise FlowV2ValidationError("長文CSVの列、原文ID、リビジョンまたは本文を確認してください。")
    try:
        return json.loads(result.stdout)
    except ValueError as error:
        raise FlowV2ValidationError("長文CSVの変換結果が不正です。") from error


def validate_passages(passages, *, drafts=False):
    """Validate a list of authored passages. Draft flags are never mutated."""
    if not isinstance(passages, list) or not passages or len(passages) > 500:
        raise FlowV2ValidationError("長文教材を1～500件指定してください。")
    try:
        body = json.dumps(passages, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
        payload = body.encode("utf-8")
    except (TypeError, ValueError, UnicodeError, RecursionError) as error:
        raise FlowV2ValidationError("長文データはUTF-8のJSONで指定してください。") from error
    if len(payload) > _INPUT_LIMIT:
        raise FlowV2ValidationError("長文データは1回につき10 MB以内で指定してください。")

    command = "validate-draft" if drafts else "validate"
    result = _run(command, payload)
    if result.returncode:
        validation = result.stderr.decode("utf-8", errors="replace").strip()
        if result.returncode == 1 and "\n" not in validation and 0 < len(validation) <= 240:
            raise FlowV2ValidationError(validation)
        raise FlowV2ValidationError("長文教材の検証器が正常に完了しませんでした。")
    try:
        report = json.loads(result.stdout)
        if not isinstance(report, dict) or report.get("validated_passages") != len(passages):
            raise ValueError("Unexpected validation response")
    except (UnicodeError, ValueError) as error:
        raise FlowV2ValidationError("長文教材の検証結果が不正です。") from error
