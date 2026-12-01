"""Opt-in Discord management commands for the separate long-form history flow."""
import asyncio
import io
import json
import os
import re
from hashlib import sha256

import discord
from discord import app_commands

from discord_display import escape_discord_text
from flow_schema import FlowError


MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024
_PLAN_HASH = re.compile(r'[a-f0-9]{64}')
_PASSAGE_ID = re.compile(r'[a-z][a-z0-9_-]{0,63}')


def enabled_targets(host):
    enabled = os.environ.get('FLOW_V2_ENABLED', '').strip()
    if enabled in {'', '0'}:
        return None
    if enabled != '1':
        raise FlowError('FLOW_V2_ENABLED は 0 または 1 で指定してください。')
    from flow_v2_sheets import FlowV2Targets

    admin = os.environ.get('FLOW_V2_ADMIN_SPREADSHEET_ID', '').strip()
    public = os.environ.get('FLOW_V2_PUBLIC_SPREADSHEET_ID', '').strip()
    targets = FlowV2Targets(admin, public)
    quiz_ids = {
        host.sheet_config()[0], host.public_sheet_config()[0],
        os.environ.get('GOOGLE_SHEETS_SPREADSHEET_ID', '').strip(),
        os.environ.get('PUBLIC_QUESTIONS_SPREADSHEET_ID', '').strip(),
    }
    swapped_flow_ids = (
        admin == os.environ.get('FLOW_PUBLIC_SPREADSHEET_ID', '').strip() or
        public == os.environ.get('FLOW_ADMIN_SPREADSHEET_ID', '').strip()
    )
    if quiz_ids.intersection((admin, public)) or swapped_flow_ids:
        raise FlowError('長文管理・公開には一問一答と分離した所定の接続先を指定してください。')
    return targets


def _store(host):
    targets = enabled_targets(host)
    if targets is None:
        raise FlowError('長文教材管理を利用するには専用設定を有効にしてください。')
    from flow_v2_sheets import FlowV2Sheets
    from flow_v2_store import FlowV2Store

    admins = {user_id.strip() for user_id in os.environ.get('ADMIN_USER_IDS', '').split(',') if user_id.strip()}
    return FlowV2Store(FlowV2Sheets(host.sheets_client(), targets), admins=admins)


def _unique_object(items):
    result = {}
    for key, value in items:
        if key in result:
            raise ValueError('Duplicate JSON field')
        result[key] = value
    return result


def _unsupported_constant(_value):
    raise ValueError('Non-finite number')


def _parse_attachment(data, unit_id):
    try:
        value = json.loads(data.decode('utf-8-sig'), object_pairs_hook=_unique_object, parse_constant=_unsupported_constant)
    except (ValueError, RecursionError) as error:
        raise FlowError('重複項目のないUTF-8 JSONの原文または原文配列を添付してください。') from error
    passages = value if isinstance(value, list) else [value]
    if not passages or any(not isinstance(passage, dict) or passage.get('unit_id') != unit_id for passage in passages):
        raise FlowError('指定した単元の原文だけを添付してください。')
    return passages


def _parse_csv_attachment(data, unit_id):
    from flow_v2_validate import read_draft_csv

    try:
        passages = read_draft_csv(data)
    except ValueError as error:
        raise FlowError(str(error)) from error
    if not isinstance(passages, list) or not passages or any(p.get('unit_id') != unit_id for p in passages):
        raise FlowError('指定した単元の原文だけを添付してください。')
    return passages


async def _attachment(file, unit_id):
    filename = file.filename.lower()
    if not filename.endswith(('.json', '.csv')) or not 0 < file.size <= MAX_ATTACHMENT_BYTES:
        raise FlowError('5 MiB以内のJSONまたはCSVを添付してください。')
    data = await file.read()
    if not 0 < len(data) <= MAX_ATTACHMENT_BYTES:
        raise FlowError('5 MiB以内のJSONまたはCSVを添付してください。')
    parser = _parse_csv_attachment if filename.endswith('.csv') else _parse_attachment
    return await asyncio.to_thread(parser, data, unit_id)


def _check_plan(apply, plan_hash):
    if apply:
        if not _PLAN_HASH.fullmatch(plan_hash):
            raise FlowError('最初に差分を確認し、同じ操作を apply=true と表示された plan_hash で実行してください。')
    elif plan_hash:
        raise FlowError('plan_hash は apply=true の操作で指定してください。')


def _targets(passage_id):
    if passage_id is None:
        return None
    if not _PASSAGE_ID.fullmatch(passage_id):
        raise FlowError('原文IDを確認してください。')
    return [passage_id]


def _summary(records):
    return [{
        'id': record['passage']['id'],
        'title': record['passage']['title'],
        'revision': record['passage']['revision'],
        'status': record['status'],
    } for record in records]


def register_flow_v2_commands(host, parent):
    existing = parent.get_command('long')
    if existing is not None:
        return existing
    group = app_commands.Group(name='long', description='世界史の長文原文・出題パターンを管理します')

    async def authorize(interaction):
        if not await host.defer_interaction(interaction):
            return False
        if interaction.guild_id is None or not host.allowed_user(interaction):
            await host.audit(interaction, 'operation_failure', False)
            await host.send_pages(interaction, 'サーバー内の管理者だけが利用できます。')
            return False
        return True

    async def send_result(interaction, result):
        output = json.dumps(result, ensure_ascii=False, indent=2)
        if len(output) <= 5400:
            await host.send_pages(interaction, escape_discord_text(output))
            return
        plan_hash = result.get('hash')
        message = '結果は添付JSONを確認してください。'
        if isinstance(plan_hash, str) and _PLAN_HASH.fullmatch(plan_hash):
            message += f' plan_hash: `{plan_hash}`'
        await interaction.followup.send(
            message, file=discord.File(io.BytesIO(output.encode('utf-8')), filename='history-flow-v2-review.json'),
            ephemeral=True, allowed_mentions=discord.AllowedMentions.none(),
        )

    async def execute(interaction, work):
        async with host._SHEET_MUTATION_LOCK:
            return await asyncio.to_thread(work)

    async def report(interaction, work):
        if not await authorize(interaction):
            return
        try:
            result = await work()
        except FlowError as error:
            await host.send_pages(interaction, escape_discord_text(str(error)))
        except Exception:
            await host.send_pages(interaction, '長文管理の操作を完了できません。設定・接続・未完了操作を確認してください。')
        else:
            await send_result(interaction, result)

    async def mutation(interaction, action, apply, plan_hash, *, unit_id=None, passage_id=None, file=None, reviewed=False):
        async def work():
            _check_plan(apply, plan_hash)
            actor = interaction.user.id
            if action == 'recover':
                return await execute(interaction, lambda: _store(host).recover(actor=actor, apply=apply, expected_plan=plan_hash))
            ids = _targets(passage_id)
            passages = await _attachment(file, unit_id) if file is not None else None
            return await execute(interaction, lambda: _store(host).execute(
                action, actor=actor, unit_id=unit_id, ids=ids, passages=passages, reviewed=reviewed,
                apply=apply, expected_plan=plan_hash,
            ))
        await report(interaction, work)

    @group.command(name='import', description='原文JSON・CSVを確認して長文教材の下書きを登録します')
    async def import_passages(interaction: discord.Interaction, unit_id: str, file: discord.Attachment, apply: bool=False, plan_hash: str=''):
        await mutation(interaction, 'import', apply, plan_hash, unit_id=unit_id, file=file)

    @group.command(name='edit', description='指定単元の原文を次のリビジョンのJSON・CSVで差し替えます')
    async def edit(interaction: discord.Interaction, unit_id: str, file: discord.Attachment, apply: bool=False, plan_hash: str=''):
        await mutation(interaction, 'edit', apply, plan_hash, unit_id=unit_id, file=file)

    @group.command(name='review', description='史実・出典・正解の一意性を確認した原文をレビュー済みにします')
    async def review(interaction: discord.Interaction, unit_id: str, passage_id: str | None=None, reviewed: bool=False,
                     apply: bool=False, plan_hash: str=''):
        await mutation(interaction, 'review', apply, plan_hash, unit_id=unit_id, passage_id=passage_id, reviewed=reviewed)

    @group.command(name='approve', description='レビュー済みの指定原文または単元の公開候補を承認します')
    async def approve(interaction: discord.Interaction, unit_id: str, passage_id: str | None=None, apply: bool=False, plan_hash: str=''):
        await mutation(interaction, 'approve', apply, plan_hash, unit_id=unit_id, passage_id=passage_id)

    @group.command(name='publish', description='承認済みの指定原文または単元を公開用タブへ反映します')
    async def publish(interaction: discord.Interaction, unit_id: str, passage_id: str | None=None, apply: bool=False, plan_hash: str=''):
        await mutation(interaction, 'publish', apply, plan_hash, unit_id=unit_id, passage_id=passage_id)

    @group.command(name='unpublish', description='指定原文または単元の公開を取り消します')
    async def unpublish(interaction: discord.Interaction, unit_id: str, passage_id: str | None=None, apply: bool=False, plan_hash: str=''):
        await mutation(interaction, 'unpublish', apply, plan_hash, unit_id=unit_id, passage_id=passage_id)

    @group.command(name='recover', description='中断した長文管理操作のロールバックを確認・実行します')
    async def recover(interaction: discord.Interaction, apply: bool=False, plan_hash: str=''):
        await mutation(interaction, 'recover', apply, plan_hash)

    @group.command(name='validate', description='添付JSON・CSVまたは指定単元の管理原文を構造検証します')
    async def validate(interaction: discord.Interaction, unit_id: str, file: discord.Attachment | None=None):
        async def work():
            from flow_v2_validate import validate_passages

            if file is not None:
                passages = await _attachment(file, unit_id)
            else:
                records = await execute(interaction, lambda: _store(host).show(unit_id, actor=interaction.user.id))
                passages = [record['passage'] for record in records]
            if passages:
                try:
                    await asyncio.to_thread(validate_passages, passages, drafts=True)
                except ValueError as error:
                    raise FlowError('原文の構造が不正です。validate-draft でエラー箇所を確認してください。') from error
            return {
                'unit_id': unit_id, 'validated_passages': len(passages),
                'pending_patterns': sum(not pattern['reviewed'] for p in passages for pattern in p['patterns']),
            }
        await report(interaction, work)

    @group.command(name='show', description='原文の本文・パターン・レビュー状態を表示します')
    async def show(interaction: discord.Interaction, unit_id: str, passage_id: str):
        async def work():
            ids = _targets(passage_id)
            records = await execute(interaction, lambda: _store(host).show(unit_id, actor=interaction.user.id, ids=ids))
            return {'records': records}
        await report(interaction, work)

    @group.command(name='list', description='指定単元の原文と管理状態を表示します')
    async def list_passages(interaction: discord.Interaction, unit_id: str, page: app_commands.Range[int, 1]=1):
        async def work():
            records = await execute(interaction, lambda: _store(host).show(unit_id, actor=interaction.user.id))
            return {'page': page, 'total': len(records), 'passages': _summary(records[(page - 1) * 10:page * 10])}
        await report(interaction, work)

    @group.command(name='snapshot', description='承認・公開を照合しPages用の公開スナップショットを取得します')
    async def snapshot(interaction: discord.Interaction):
        if not await authorize(interaction):
            return
        try:
            value = await execute(interaction, lambda: _store(host).export_release_snapshot(actor=interaction.user.id))
            payload = json.dumps(value, ensure_ascii=False, separators=(',', ':'), allow_nan=False).encode('utf-8')
            if len(payload) > MAX_ATTACHMENT_BYTES:
                raise FlowError('添付の上限を超えました。専用実行機で公開スナップショットを書き出してください。')
            await interaction.followup.send(
                f'公開原文 {len(value["passages"])} 件。SHA-256 {sha256(payload).hexdigest()}。',
                file=discord.File(io.BytesIO(payload), filename='history-flow-v2.json'),
                ephemeral=True, allowed_mentions=discord.AllowedMentions.none(),
            )
        except FlowError as error:
            await host.send_pages(interaction, escape_discord_text(str(error)))
        except Exception:
            await host.send_pages(interaction, '公開スナップショットを取得できません。接続と承認記録を確認してください。')

    parent.add_command(group)
    return group
