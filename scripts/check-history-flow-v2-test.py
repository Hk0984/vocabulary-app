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
    if (not isinstance(test, dict) or not isinstance(production, dict) or set(test) != FIELDS
            or set(production) != {'sheets', 'discord', 'firebase_projects', 'preview_origins'}):
        raise ValueError('既知の接続先を全項目指定してください。')
    sheets = identifiers(test['sheets'], r'[A-Za-z0-9_-]{10,128}', 2)
    live_sheets = identifiers(production['sheets'], r'[A-Za-z0-9_-]{10,128}')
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
    if (variables.get('HISTORY_ENVIRONMENT_FILE') or variables.get('HISTORY_ENVIRONMENT')
            or variables.get('FLOW_V2_ENABLED') != '1'):
        raise ValueError('テスト専用シェルで直接設定し、環境プロファイルの自動選択を解除してください。')
    long = [variables.get('FLOW_V2_ADMIN_SPREADSHEET_ID'), variables.get('FLOW_V2_PUBLIC_SPREADSHEET_ID')]
    if long != test['sheets'] or variables.get('DISCORD_GUILD_ID') != test['discord']['guild_id']:
        raise ValueError('Botの長文管理先・公開先またはDiscordサーバーがテスト先と一致しません。')
    regular = [variables.get('GOOGLE_SHEETS_SPREADSHEET_ID'), variables.get('PUBLIC_QUESTIONS_SPREADSHEET_ID')]
    old = [variables.get('FLOW_ADMIN_SPREADSHEET_ID'), variables.get('FLOW_PUBLIC_SPREADSHEET_ID')]
    if any(old) or variables.get('FLOW_ADMIN_SHEET_NAME') or variables.get('FLOW_PUBLIC_SHEET_NAME'):
        raise ValueError('今回のテスト用Botでは旧FLOWの接続指定を解除してください。')
    targets = identifiers(regular + long, r'[A-Za-z0-9_-]{10,128}', 4)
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
