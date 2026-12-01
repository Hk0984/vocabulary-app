"""Non-secret environment registry and explicit content-bound publication approvals."""
import json
import os
import re
from datetime import datetime, timezone
from functools import lru_cache
from pathlib import Path, PureWindowsPath
from history_data import question_digest
from flow_store import digest

REPO_ROOT = Path(__file__).resolve().parents[1]


def repository_path(value):
    path = Path(value)
    if os.name != 'nt' and PureWindowsPath(value).drive:
        raise ValueError('Windowsのパスを使用中です。この環境のパスへ変更してください')
    return path if path.is_absolute() else REPO_ROOT / path


class ApprovalRequiredError(RuntimeError):
    pass

def read_local_json(path):
    path=Path(path)
    name=path.name.lower()
    if path.suffix.lower()!='.json' or '.env' in name or any(w in name for w in ['service-account','service_account','credentials','firebase-adminsdk']):
        raise ValueError('認証情報ではない専用JSON設定を指定してください')
    if path.is_symlink() or not path.is_file() or path.stat().st_nlink>1:raise ValueError('通常ファイルの専用JSONを指定してください')
    if path.stat().st_size>2*1024*1024:raise ValueError('JSON設定は2MiB以内にしてください')
    return json.loads(path.read_text(encoding='utf-8-sig'))

def load_profile(path,name):
    data=read_local_json(path)
    if set(data)!={'schema_version','legacy_spreadsheet_ids','environments'} or data['schema_version']!='1.0':raise ValueError('環境設定の形式が不正です')
    if not isinstance(data['legacy_spreadsheet_ids'],list) or len(data['legacy_spreadsheet_ids'])<2 or any(not isinstance(v,str) or not v for v in data['legacy_spreadsheet_ids']):raise ValueError('旧シートIDを管理用・公開用とも記録してください')
    if not isinstance(data['environments'],dict) or name not in data['environments']:raise ValueError('指定した新環境が登録されていません')
    prefixes=set();used_ids=set()
    allowed={'management_spreadsheet_id','management_sheet_name','public_spreadsheet_id','public_sheet_name','id_prefix','review_file'}
    for entry in data['environments'].values():
        if not isinstance(entry,dict) or set(entry)!=allowed or any(not isinstance(v,str) or not v.strip() or v!=v.strip() for v in entry.values()):raise ValueError('環境設定の項目が不正です（鍵・トークンは格納しないでください）')
        if not re.fullmatch(r'hv1_[a-z][a-z0-9_]{1,40}_',entry['id_prefix']) or entry['id_prefix'] in prefixes:raise ValueError('新環境のID接頭辞が不正または重複しています')
        prefixes.add(entry['id_prefix'])
        ids=[entry['management_spreadsheet_id'],entry['public_spreadsheet_id']]
        if ids[0]==ids[1] or any(i in data['legacy_spreadsheet_ids'] for i in ids):raise ValueError('新旧・管理公開のシートIDを分離してください')
        if any(i in used_ids for i in ids):raise ValueError('新環境同士で接続先を使い回さないでください')
        used_ids.update(ids)
    selected=dict(data['environments'][name])
    review=Path(selected['review_file'])
    selected['review_file']=str(review if review.is_absolute() else Path(path).resolve().parent/review)
    return selected

@lru_cache(maxsize=4)
def _profile_snapshot(filename,name):
    return load_profile(filename,name)

def active_profile():
    filename=os.environ.get('HISTORY_ENVIRONMENT_FILE')
    selected=os.environ.get('HISTORY_ENVIRONMENT')
    if not filename and not selected:return None  # Preserve existing legacy configuration.
    if not filename or not selected:raise RuntimeError('環境JSONと環境名を両方明示してください')
    try:
        profile=dict(_profile_snapshot(str(repository_path(filename)),selected))
        old={os.environ.get('GOOGLE_SHEETS_SPREADSHEET_ID'),os.environ.get('PUBLIC_QUESTIONS_SPREADSHEET_ID')}-{None,''}
        if profile['management_spreadsheet_id'] in old or profile['public_spreadsheet_id'] in old:raise ValueError('旧接続先を新環境として使用できません')
        return profile
    except (ValueError,OSError,TypeError,KeyError) as error:
        raise RuntimeError('新環境設定を検証できません。旧接続先へ自動フォールバックしません。') from error

def require_approved(rows,profile):
    if not profile:return
    try:
        manifest=read_local_json(profile['review_file'])
        if manifest.get('schema_version')!='1.0' or manifest.get('id_prefix')!=profile['id_prefix'] or not isinstance(manifest.get('questions'),dict):raise ValueError()
        for row in rows:
            entry=manifest['questions'].get(row['id'],{})
            if not row['id'].startswith(profile['id_prefix']) or entry.get('approved') is not True or entry.get('sha256')!=question_digest(row):raise ValueError()
            if not all(entry.get(key) is True for key in ['answer_unique','historical_content','classification']):raise ValueError()
            if not isinstance(entry.get('reviewed_by'),str) or not entry['reviewed_by'].strip() or not isinstance(entry.get('reviewed_at'),str) or not entry['reviewed_at'].strip():raise ValueError()
    except (ValueError,OSError,TypeError,KeyError,AttributeError) as error:
        raise ApprovalRequiredError('未承認・内容変更・承認記録不備の問題があります。公開を中止しました。') from error


def approve_batch(profile, rows, batch_id, actor, expected_hash=''):
    if not profile or not batch_id:
        raise ApprovalRequiredError('一問一答の承認には分離済み環境が必要です。')
    path = Path(profile['review_file'])
    manifest = read_local_json(path)
    prefix = profile['id_prefix']
    if (not isinstance(manifest, dict) or set(manifest) != {'schema_version', 'id_prefix', 'questions'}
            or manifest['schema_version'] != '1.0' or manifest['id_prefix'] != prefix
            or not isinstance(manifest['questions'], dict)):
        raise ApprovalRequiredError('承認ファイルの形式が不正です。')
    selected = [row for row in rows if row['batch_id'] == batch_id]
    hashes = {row['id']: question_digest(row) for row in selected}
    if (not hashes or len(hashes) != len(selected)
            or any(row['status'] != 'draft' or not row['id'].startswith(prefix) for row in selected)
            or sum(row['id'] in hashes for row in rows) != len(hashes)):
        raise ApprovalRequiredError('対象が下書きバッチではないか、対象IDが重複しています。')
    plan = digest([prefix, batch_id, str(actor), sorted(hashes.items()), manifest])
    if not expected_hash:
        return plan, list(hashes)
    if expected_hash != plan:
        raise ApprovalRequiredError('問題または承認記録が変更されました。差分を確認して承認し直してください。')
    reviewed_at = datetime.now(timezone.utc).isoformat()
    for key, sha in hashes.items():
        manifest['questions'][key] = {
            'sha256': sha, 'approved': True, 'answer_unique': True,
            'historical_content': True, 'classification': True,
            'reviewed_by': str(actor), 'reviewed_at': reviewed_at,
        }
    if len(json.dumps(manifest, ensure_ascii=False).encode('utf-8')) > 2 * 1024 * 1024:
        raise ApprovalRequiredError('承認ファイルが容量上限を超えます。')
    if path.is_symlink():
        raise ApprovalRequiredError('承認ファイルの接続先を確認してください。')
    from flow_v2_store import FlowV2Store
    FlowV2Store._save(path, manifest)
    return plan, list(hashes)
