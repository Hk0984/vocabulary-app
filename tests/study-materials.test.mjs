import assert from 'node:assert/strict';
import test from 'node:test';
import '../attribute-tags.js';
import '../study-materials.js';
import '../study-progress-core.js';

const core = globalThis.StudyMaterials;
const headers = ['ID', '表面', '裏面'];
const parse = values => core.validate(values, globalThis.AttributeTags.parse);
const sheet = (title, sheetId, extra = {}) => ({ properties: { title, sheetId, ...extra } });
const named = (title, sheetId) => core.catalog('spreadsheet_A', [sheet(title, sheetId)])[0];
const identify = (title, sheetId, rows, revisions) => core.identify(parse([headers, ...rows]).words, named(title, sheetId), revisions);

test('adding, renaming and moving tabs keeps material IDs while a same-name replacement gets a new ID', () => {
    const first = core.catalog('spreadsheet_A', [sheet('英単語', 0), sheet('古文単語', 42)]);
    const reordered = core.catalog('spreadsheet_A', [
        sheet('古文単語', 42), sheet('追加', 7), sheet('英単語改訂', 0), sheet('英単語', 12),
        sheet('管理用', 15), sheet('内部', 16, { hidden: true }), sheet('history_questions', 8)
    ]);
    assert.equal(reordered.length, 4);
    assert.equal(reordered[2].materialId, first[0].materialId);
    assert.equal(reordered[0].materialId, first[1].materialId);
    assert.notEqual(reordered[3].materialId, first[0].materialId);
    assert.notEqual(core.materialId('spreadsheet_B', 0), first[0].materialId);
});

test('bad rows and duplicated IDs are excluded together, while another row or sheet remains usable', () => {
    const result = parse([[...headers, 'front_tags'], ['1', 'a', 'あ'], ['01', 'b', 'び'],
        ['2', 'c', 'し'], ['3', 'Ｃ', 'し'], ['5', 'd', ''], ['6', 'e', 'え', 'number/no/no'],
        ['7.1', 'f', 'ふ'], ['9', 'g', 'ぐ'], ['0', 'h', 'は']]);
    assert.deepEqual(result.words.map(word => word.id), [9, 0]);
    assert.deepEqual(result.issues.map(issue => issue.code), [
        'duplicate-id', 'duplicate-id', 'duplicate-card', 'duplicate-card', 'empty', 'tags', 'id'
    ]);
    assert.deepEqual(parse([['front', 'back'], ['fox', 'きつね']]).issues, [{ row: 1, code: 'column', field: 'id' }]);
});

test('reordering and adding cards preserves identity, while replacements and equal IDs in another sheet differ', async () => {
    const [first, second] = await identify('英語', 1, [['1', 'Apple', 'りんご'], ['2', 'pear', '洋梨']]);
    const [moved, appended, replaced] = await identify('名前変更', 1, [
        ['2', 'pear', '洋梨'], ['3', 'fox', 'きつね'], ['1', 'apple', 'りんご']
    ]);
    const [separate] = await identify('他教材', 2, [['1', 'Apple', 'りんご']]);
    assert.equal(core.questionKey(moved), core.questionKey(second));
    assert.notEqual(core.questionKey(appended), core.questionKey(second));
    assert.notEqual(core.questionKey(replaced), core.questionKey(first));
    assert.notEqual(core.documentId(separate), core.documentId(first));
    const [reviewed] = await identify('名前変更', 1, [['1', 'apple', 'りんご']],
        { 1: { [replaced.contentVersion]: first.contentVersion } });
    assert.equal(core.questionKey(reviewed), core.questionKey(first));
    assert.notEqual(reviewed.contentVersion, first.contentVersion);
    assert.equal(await core.version(' Cafe\u0301 ', ' A\r\nB '), await core.version('Café', 'A\nB'));
});

test('numbered subcards keep distinct progress and use their parent ID for ranges', async () => {
    const [parent, first, second] = await identify('古文単語', 1, [
        ['178', '親', '親の意味'], ['178-1', '枝一', '枝一の意味'], ['178-2', '枝二', '枝二の意味']
    ]);
    assert.deepEqual([parent.id, first.id, second.id], [178, '178-1', '178-2']);
    assert.equal(core.rangeId(first.id), 178);
    assert.equal(core.documentId(first), core.documentId(parent));
    assert.equal(new Set([parent, first, second].map(core.questionKey)).size, 3);
    const duplicates = parse([headers, ['178-1', '枝一', '甲'], ['178-1', '枝二', '乙']]);
    assert.deepEqual(duplicates.issues.map(issue => issue.code), ['duplicate-id', 'duplicate-id']);
    const old = { total: 1, correct: 1, wrong: 0, front: first.front, back: first.back };
    assert.deepEqual(core.migration({}, [first], [['旧名', { id_178: old, ['front_' + first.front]: old }]]).writes, {});
});

test('migration imports an exact source once, preserves existing answers, and leaves changes to review', async () => {
    const [word, replaced] = await identify('英語', 1, [['1', 'apple', 'りんご'], ['2', 'pear', '洋梨']]);
    const key = core.questionKey(word);
    const source = { id_1: { total: 7, correct: 4, wrong: 3, front: 'apple', back: 'りんご' },
        id_2: { total: 1, correct: 1, wrong: 0, front: 'grape', back: 'ぶどう' } };
    const shard = { [key]: { total: 3, correct: 2, wrong: 1, directions: { frontToBack: {} } } };
    const result = core.migration(shard, [word, replaced], [['旧名', source]]);
    assert.deepEqual(result.audit.before, { entries: 1, total: 3, correct: 2, wrong: 1 });
    assert.deepEqual(result.audit.after, { entries: 1, total: 10, correct: 6, wrong: 4 });
    assert.deepEqual(result.audit.imported, { entries: 1, total: 7, correct: 4, wrong: 3 });
    assert.equal(result.audit.unmatched, 1);
    assert.deepEqual(result.writes[key].directions, shard[key].directions);
    const repeat = core.migration(result.writes, [word, replaced], [['旧名', source]]);
    assert.deepEqual(repeat.writes, {});
    assert.deepEqual(repeat.audit.before, repeat.audit.after);
    const late = core.migration(result.writes, [word], [['旧名', { id_1: { ...source.id_1, total: 8, wrong: 4 } }]]);
    assert.equal(late.audit.conflicts, 1);
    assert.deepEqual(late.writes, {});
    assert.equal(source.id_1.total, 7);
});

test('legacy names need a reviewed, unambiguous source and never claim the history document', () => {
    const math = named('数学', 1).materialId, english = named('英語', 2).materialId;
    assert.throws(() => core.reviewedSources({ [math]: ['A/B'], [english]: ['A B'] }), /Ambiguous/);
    assert.throws(() => core.reviewedSources({ [math]: ['history questions'] }), /Invalid/);
    assert.equal(core.reviewedSources({ [math]: ['数学旧版'] }).exactTitles.get('数学旧版'), math);
});

test('the time report groups stable IDs across renames and keeps unresolved legacy and reused names distinct', () => {
    const progress = globalThis.StudyProgressCore;
    const day = progress.parseDay('2026-12-13');
    const id = named('改名後', 1).materialId, anotherId = named('改名後', 2).materialId;
    const row = (material, materialId) => ({ ...progress.empty(), activeMs: 1000, source: 'app',
        subject: '英語', genre: material, material, materialId, day, kind: 'quiz' });
    const report = progress.summarize([row('初版', id), row('改名後', id), row('改名後', anotherId), row('改名後')], day, day);
    assert.deepEqual(report.materials.map(([, totals]) => totals.activeMs), [2000, 1000, 1000]);
    assert.equal(report.total.activeMs, 4000);
});
