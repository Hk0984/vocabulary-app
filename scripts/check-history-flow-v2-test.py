"""Check non-secret environment IDs before a test-only rollout. No network I/O."""
import argparse
import json
import os
from pathlib import Path
import re
import sys
from urllib.parse import urlsplit

PROJECT = 'demo-vocab-app-security'
FIELDS = {'sheets', 'discord', 'firebase_project', 'preview_origin'}
OPTIONAL_SHEETS = {'qa_sheets', 'legacy_flow_sheets'}
SHEET_ID = r'[A-Za-z0-9_-]{10,128}'


def identifiers(value, pattern, count=None):
    if (not isinstance(value, list) or not value or count is not None and len(value) != count
            or not all(isinstance(item, str) and re.fullmatch(pattern, item) for item in value)
            or len(set(value)) != len(value)):
        raise ValueError('接続先または比較用インベントリが不足しています。')
    return set(value)


def origin(value):
    if not isinstance(value, str):
        raise ValueError('HTTPSプレビューのオリジンが不足しています。')
    parsed = urlsplit(value)
    if (parsed.scheme != 'https' or not parsed.hostname or '.' not in parsed.hostname or parsed.username is not None
            or parsed.password is not None or parsed.path not in ('', '/') or parsed.query or parsed.fragment
            or parsed.hostname in {'127.0.0.1', 'localhost'} or parsed.port not in (None, 443)):
        raise ValueError('プレビューは検証済みの専用HTTPSオリジンが必要です。')
    return 'https://' + parsed.hostname


def check(profile):
    if not isinstance(profile, dict) or set(profile) != {'test', 'production'}:
        raise ValueError('テスト先と運用側インベントリの両方が必要です。')
    test, production = profile['test'], profile['production']
    if (not isinstance(test, dict) or not isinstance(production, dict)
            or not FIELDS <= test.keys() <= FIELDS | OPTIONAL_SHEETS
            or set(production) != {'sheets', 'discord', 'firebase_projects', 'preview_origins'}):
        raise ValueError('既知の接続先を全項目指定してください。')
    sheets = identifiers(test['sheets'], SHEET_ID, 2)
    for key in OPTIONAL_SHEETS & test.keys():
        extra = identifiers(test[key], SHEET_ID, 2)
        if sheets & extra:
            raise ValueError('テストの教材種別ごとにSheetsを分離してください。')
        sheets.update(extra)
    live_sheets = identifiers(production['sheets'], SHEET_ID)
    if sheets & live_sheets:
        raise ValueError('テストSheetsと本番Sheetsが重複しています。')
    if not isinstance(test['discord'], dict) or set(test['discord']) != {'bot_id', 'guild_id'}:
        raise ValueError('テスト用のBot IDとサーバーIDが必要です。')
    if not isinstance(production['discord'], dict) or set(production['discord']) != {'bot_ids', 'guild_ids'}:
        raise ValueError('運用側のBot IDとサーバーIDが必要です。')
    for kind in ('bot', 'guild'):
        target = identifiers([test['discord'][kind + '_id']], r'[1-9][0-9]{15,19}')
        if target & identifiers(production['discord'][kind + '_ids'], r'[1-9][0-9]{15,19}'):
            raise ValueError('テストDiscordと本番Discordが重複しています。')
    if test['firebase_project'] != PROJECT or PROJECT in identifiers(production['firebase_projects'], r'[a-z0-9-]{4,60}'):
        raise ValueError('承認済みデモFirebaseプロジェクトとの分離を確認できません。')
    allowed = origin(test['preview_origin'])
    if allowed in {origin(value) for value in identifiers(production['preview_origins'], r'https://[^\s]{3,200}')} | {'https://hk0984.github.io'}:
        raise ValueError('テストプレビューと本番公開先が重複しています。')


def check_bot_targets(profile, variables):
    """Check only non-secret routing variables in a clean, test-only shell."""
    test, production = profile['test'], profile['production']
    if variables.get('FLOW_V2_ENABLED') != '1':
        raise ValueError('テスト専用シェルで長文機能を有効にしてください。')
    long = [variables.get('FLOW_V2_ADMIN_SPREADSHEET_ID'), variables.get('FLOW_V2_PUBLIC_SPREADSHEET_ID')]
    if long != test['sheets'] or variables.get('DISCORD_GUILD_ID') != test['discord']['guild_id']:
        raise ValueError('Botの長文管理先・公開先またはDiscordサーバーがテスト先と一致しません。')
    regular = [variables.get('GOOGLE_SHEETS_SPREADSHEET_ID'), variables.get('PUBLIC_QUESTIONS_SPREADSHEET_ID')]
    old = [variables.get('FLOW_ADMIN_SPREADSHEET_ID'), variables.get('FLOW_PUBLIC_SPREADSHEET_ID')]
    old_titles = [variables.get('FLOW_ADMIN_SHEET_NAME'), variables.get('FLOW_PUBLIC_SHEET_NAME')]
    if 'legacy_flow_sheets' in test:
        if old != test['legacy_flow_sheets'] or old_titles != ['history_flow_admin', 'history_flow_public']:
            raise ValueError('旧FLOWのテスト専用IDとタブ名が一致しません。')
    elif any(old + old_titles):
        raise ValueError('指定されていない旧FLOW接続先を解除してください。')
    config, name = variables.get('HISTORY_ENVIRONMENT_FILE'), variables.get('HISTORY_ENVIRONMENT')
    if config or name:
        if not config or not name or 'qa_sheets' not in test or any(regular):
            raise ValueError('一問一答の分離プロファイルとテストID明記が必要です。直接設定は解除してください。')
        bot_dir = Path(__file__).resolve().parents[1] / 'bot'
        if str(bot_dir) not in sys.path:
            sys.path.insert(0, str(bot_dir))
        from history_environment import load_profile, repository_path
        try:
            selected = load_profile(repository_path(config), name)
        except (OSError, ValueError, TypeError, KeyError):
            raise ValueError('一問一答の分離プロファイルが不正です。') from None
        regular = [selected['management_spreadsheet_id'], selected['public_spreadsheet_id']]
    if 'qa_sheets' in test and regular != test['qa_sheets']:
        raise ValueError('一問一答の管理・公開IDがテスト先と一致しません。')
    targets = identifiers(regular + long + (old if 'legacy_flow_sheets' in test else []), SHEET_ID)
    if targets.intersection(production['sheets']):
        raise ValueError('BotのSheets接続先と本番のインベントリが重複しています。')
    if not re.fullmatch(r'[1-9][0-9]{15,19}(\s*,\s*[1-9][0-9]{15,19})*', variables.get('ADMIN_USER_IDS', '')):
        raise ValueError('テストDiscordの管理者IDを指定してください。')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('profile', type=Path)
    parser.add_argument('--bot-env', action='store_true', help='Check the active test shell routing variables')
    args = parser.parse_args()
    try:
        if args.profile.suffix != '.json' or args.profile.is_symlink() or args.profile.stat().st_size > 4096:
            raise ValueError('資格情報を含まない小さな通常JSONが必要です。')
        profile = json.loads(args.profile.read_text(encoding='utf-8'))
        check(profile)
        if args.bot_env:
            local_override = Path(__file__).resolve().parents[1] / 'bot' / '.env'
            if local_override.exists() or local_override.is_symlink():
                raise ValueError('Botのローカル自動設定が存在します。専用のクリーンなチェックアウトを使用してください。')
            check_bot_targets(profile, os.environ)
    except (OSError, ValueError, TypeError) as error:
        print(str(error) if type(error) is ValueError else '接続先を検証できません。', file=sys.stderr)
        sys.exit(1)
    print('指定された非機密IDの分離を確認しました。外部接続は行っていません。')
