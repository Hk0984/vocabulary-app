"""Check non-secret environment IDs before a test-only rollout. No network I/O."""
import argparse
import json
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


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('profile', type=Path)
    args = parser.parse_args()
    try:
        if args.profile.suffix != '.json' or args.profile.is_symlink() or args.profile.stat().st_size > 4096:
            raise ValueError('資格情報を含まない小さな通常JSONが必要です。')
        check(json.loads(args.profile.read_text(encoding='utf-8')))
    except (OSError, ValueError, TypeError) as error:
        print(str(error) if type(error) is ValueError else '接続先を検証できません。', file=sys.stderr)
        sys.exit(1)
    print('指定された非機密IDの分離を確認しました。外部接続は行っていません。')
