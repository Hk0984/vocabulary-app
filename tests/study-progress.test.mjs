import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import '../study-progress-core.js';
import '../study-chronicle.js';
import '../study-progress-store.js';
import { buildStudyProgressRules } from '../scripts/build-study-progress-rules.mjs';

const core = globalThis.StudyProgressCore;
const { store } = globalThis.StudyProgressStorage;
const dated = value => Date.parse(value + '+09:00');
const day = core.parseDay('2026-11-30');
const raw = fields => ({ ...core.empty(), id: core.id(), day, source: 'manual', kind: 'manual', subject: '数学',
    material: '問題集', genre: '外部学習', unit: '', format: '外部学習', note: '', activeMs: 1_800_000, ...fields });
const meta = { subject: '世界史', material: '世界史の流れ', genre: '穴埋め', unit: '古代', kind: 'long', format: '混合形式' };

test('delivery import validates and deduplicates by ID without replacing a previously imported chapter', () => {
    const { parse, merge, list } = globalThis.StudyChronicle;
    const base = { id: 'wh-1', date: '2026-11-30', number: 1, subject: '世界史', period: '古代', region: 'アジア',
        unit: '秦', title: '統一', body: '<b>本文</b>', sources: ['校内教材 p.10'] };
    const [item] = parse('```json\n' + JSON.stringify(base) + '\n```');
    assert.equal(item.body, '<b>本文</b>');
    assert.deepEqual(merge([item], [item]), { rows: [item], added: 0 });
    assert.throws(() => merge([item], [{ ...item, body: '差し替え' }]), /固定ID/);
    assert.throws(() => parse(JSON.stringify({ ...base, date: '2026-02-30' })), /配信日/);
    assert.deepEqual(list([item], new Set(), { day, status: 'today', query: '古代 秦' }), [item]);
    assert.deepEqual(list([item], new Set(['wh-1']), { day, status: 'unread' }), []);
});

test('chronicle Sheets only accept the configured tab, exact header and literal JSON rows', () => {
    const { sheetSource, sheetRows } = globalThis.StudyChronicle;
    const source = sheetSource('https://docs.google.com/spreadsheets/d/public-example/edit#gid=4');
    const item = { id: 'wh-1', date: '2026-11-30', number: 1, subject: '世界史', period: '古代',
        region: 'アジア', unit: '秦', title: '統一', body: '本文', sources: ['校内教材 p.10'] };
    const response = { sheets: [{ properties: { sheetId: 4, title: 'chronicle_public', sheetType: 'GRID' },
        data: [{ rowData: [['id', 'lesson_json'], ['wh-1', JSON.stringify(item)]]
            .map(row => ({ values: row.map(stringValue => ({ userEnteredValue: { stringValue } })) })) }] }] };
    assert.equal(sheetRows(response, source)[0].id, 'wh-1');
    assert.throws(() => sheetRows(response, { ...source, gid: 5 }), /gid/);
    assert.throws(() => sheetSource('https://example.org/spreadsheets/d/public-example/edit#gid=4'), /URL/);
    assert.throws(() => sheetSource('https://docs.google.com/spreadsheets/d/public-example/edit?gid=3#gid=4'), /gid/);
    const cell = response.sheets[0].data[0].rowData[1].values[0];
    cell.userEnteredValue.stringValue = 'different';
    assert.throws(() => sheetRows(response, source), /固定ID/);
    cell.userEnteredValue = { formulaValue: '="wh-1"' };
    assert.throws(() => sheetRows(response, source), /プレーンテキスト/);
});

test('Phase 7 reporting keeps reading views separate and timing overlap requires known intervals', () => {
    const reading = raw({ source: 'app', kind: 'reading', format: '配信通史', genre: '通史:wh-1', unit: '秦', offered: 1, originals: 1 });
    const report = core.summarize([reading], day, day);
    assert.equal(report.genres[0][0], '配信通史／秦');
    assert.match(core.exportReport(report, [], 'text'), /閲覧 1題/);
    assert.doesNotMatch(core.exportReport(report, [], 'text'), /解答 1/);
    const at = dated('2026-11-30T16:00:00');
    assert.equal(core.elapsed({ ms: 60_000, started: at }, at + 30_000), 90_000);
    assert.equal(core.elapsed({ ms: 60_000, started: null }, at + 30_000), 60_000);
    const recorded = raw({ note: `[計測 ${at}–${at + 120_000}]\n` });
    assert.ok(core.overlap([recorded], [at + 60_000, at + 180_000]));
    assert.ok(!core.overlap([recorded], [at + 120_000, at + 180_000]));
    assert.ok(!core.overlap([recorded], [at + 60_000, at + 180_000], recorded.id));
    assert.ok(!core.overlap([raw({ loggedAt: at })], [at, at + 60000]));
    assert.match(core.observations([], day, [])[0], /未学習と未記録/);
    assert.deepEqual(core.reviewCounts([{ nextDay: day - 1 }, { nextDay: day, memory: 'learning', assessedAt: at },
        { lastCorrect: false, lastExerciseAt: at }], day), { overdue: 1, due: 1, learning: 1, recentWrong: 1,
        priorWrong: 0, recentLearning: 1, priorLearning: 0 });
});

test('delivery reading reuses bounded daily records and retries one write after the response is lost', async () => {
    const backend = fakeCloud();
    const local = store({ storage: new MemoryStorage(), backend, uid: 'chronicle-reader' });
    let at = dated('2026-11-30T16:00:00'), monotonic = 0;
    const tracker = core.recorder({ wall: () => at, monotonic: () => monotonic,
        checkpoint: (session, rows) => local.checkpoint(session, rows, 'test') });
    tracker.start('flow');
    tracker.present({ kind: 'reading', format: '配信通史', subject: '世界史', material: '通史',
        genre: '通史:wh-1', unit: '秦' }, { original: 'wh-1' });
    monotonic += 10_000;
    at += 10_000;
    tracker.tick();
    const id = tracker.runId();
    local.finish(id, tracker.finish());
    assert.equal(backend.savedWrites, 0);
    backend.loseAck = true;
    await local.flush();
    backend.loseAck = false;
    await local.flush();
    assert.equal(backend.savedWrites, 1);
    const [row] = local.items('record');
    assert.equal(row.offered, 1);
    assert.equal(row.answered, 0);
    assert.equal(row.activeMs, 10_000);
});

class MemoryStorage {
    data = new Map();
    get length() { return this.data.size; }
    key(index) { return [...this.data.keys()][index]; }
    getItem(key) { return this.data.get(key) ?? null; }
    setItem(key, value) { this.data.set(key, value); }
    removeItem(key) { this.data.delete(key); }
}

function fakeCloud() {
    const db = { record: new Map(), goal: new Map(), usage: new Map() };
    const fixture = {
        allowed: true,
        loseAck: false,
        savedWrites: 0,
        flagReads: 0,
        listReads: 0,
        async enabled() { fixture.flagReads++; return fixture.allowed; },
        async write({ type, id, payload }) {
            const remote = db[type].get(id);
            if (remote?.mutation === payload.mutation) return { saved: remote };
            if ((remote?.revision ?? 0) !== payload.revision - 1) return { conflict: remote ?? null };
            db[type].set(id, payload);
            fixture.savedWrites++;
            if (fixture.loseAck) throw Error('connection lost after commit');
            return { saved: payload };
        },
        async goals() { return [...db.goal.values()].filter(row => !row.deleted); },
        async list(from, to, type = 'record') {
            fixture.listReads++;
            return { records: [...db[type].values()].filter(row => row.day >= from && row.day <= to), partial: false };
        }
    };
    return fixture;
}

test('JST dates validate and weeks begin on Monday even across month and year boundaries', () => {
    assert.equal(core.dayOf(dated('2026-11-29T23:59:59')), day - 1);
    assert.equal(core.dayOf(dated('2026-11-30T00:00:00')), day);
    assert.equal(core.monday(day), day);
    assert.equal(core.monday(day + 6), day);
    assert.equal(core.dateOf(core.month(day + 1)), '2026-12-01');
    assert.equal(core.parseDay('2026-02-30'), null);
    assert.equal(core.parseDay('1999-12-31'), null);
    assert.ok(core.parseDay('2024-02-29'));
});

test('memory confirmation is counted once and separately from exercise grades and retained in exports', () => {
    let time = 0;
    const tracker = core.recorder({ wall: () => core.startOf(day) + time, monotonic: () => time });
    tracker.start('vocabulary');
    tracker.present({ ...meta, kind: 'memory' });
    time += 3000;
    tracker.grade();
    tracker.grade(true);
    const [memory] = tracker.finish();
    assert.deepEqual([memory.activeMs, memory.offered, memory.confirmed, memory.answered, memory.correct], [3000, 1, 1, 0, 0]);
    const report = core.summarize([memory], day, day);
    assert.match(core.exportReport(report, [], 'text'), /暗記 表示 1問／確認 1問/);
    assert.match(core.exportReport(report, [], 'csv'), /"暗記確認"/);
    assert.equal(JSON.parse(core.exportReport(report, [], 'json')).records[0].confirmed, 1);
});

test('counts active time across JST midnight, pauses hidden and idle time, and records one grade', () => {
    let wall = dated('2026-11-29T23:59:50'), monotonic = 0;
    const advance = ms => { wall += ms; monotonic += ms; };
    const tracker = core.recorder({ wall: () => wall, monotonic: () => monotonic });
    tracker.start('flow');
    tracker.present(meta, { blanks: 3, original: 'passage-a' });
    advance(20_000);
    tracker.grade(false, 3, 2);
    tracker.grade(true, 3, 3);
    tracker.foreground(false);
    advance(300_000);
    tracker.foreground(true);
    for (let step = 0; step < 18; step++) { advance(10_000); tracker.tick(); }
    tracker.interact();
    advance(5_000);
    tracker.pause();
    advance(20_000);
    tracker.present(meta, { blanks: 2, original: 'passage-a' });
    tracker.grade(true, 2, 2);
    const [yesterday, today] = tracker.finish();
    assert.equal(yesterday.day, day - 1);
    assert.equal(yesterday.activeMs, 10_000);
    assert.equal(yesterday.offered, 1);
    assert.equal(yesterday.answered, 1);
    assert.equal(yesterday.correct, 0);
    assert.equal(yesterday.slots, 3);
    assert.equal(yesterday.slotCorrect, 2);
    assert.equal(today.day, day);
    assert.equal(today.activeMs, 105_000);
    assert.equal(today.offered, 1);
    assert.equal(today.originals, 1);
    assert.equal(today.correct, 1);
    assert.equal(today.slots, 2);
    assert.equal(yesterday.sessionId, today.sessionId);
    assert.notEqual(yesterday.id, today.id);
});

test('suspended timers and clock jumps exclude elapsed time without losing short interactions', () => {
    let wall = dated('2026-11-30T12:00:00'), monotonic = 0;
    const tracker = core.recorder({ wall: () => wall, monotonic: () => monotonic });
    tracker.start('flow');
    tracker.present(meta, { blanks: 2 });
    for (let step = 0; step < 100; step++) {
        monotonic = (step + 1) / 2;
        wall = dated('2026-11-30T12:00:00') + Math.floor(monotonic);
        tracker.interact();
    }
    wall += 300_000;
    monotonic += 300_000;
    tracker.tick();
    wall += 300_000;
    monotonic += 50;
    tracker.foreground(false);
    tracker.foreground(true);
    wall += 1000;
    monotonic += 1000;
    tracker.grade(true, 2, 2);
    tracker.grade(true, 2, 2);
    const [row] = tracker.finish();
    assert.equal(row.activeMs, 1050);
    assert.equal(row.answered, 1);
    assert.equal(row.correct, 1);
});

test('one original with two different patterns stays separate from blanks and quiz results', () => {
    const tracker = core.recorder();
    tracker.start('flow');
    tracker.present(meta, { original: 'one', blanks: 3 });
    tracker.grade(false, 3, 2);
    tracker.present({ ...meta, format: '記述' }, { original: 'one', blanks: 2 });
    tracker.grade(true, 2, 2);
    tracker.present({ ...meta, kind: 'quiz', format: '同時代判定' });
    tracker.grade(true);
    const records = tracker.finish();
    const today = core.dayOf(Date.now());
    const report = core.summarize([...records, raw({ day: today })], today, today, 'week');
    const outcomes = Object.fromEntries(report.outcomes);
    const long = outcomes['穴埋めパターン'].kinds.long;
    assert.deepEqual([long.originals, long.offered, long.answered, long.correct, long.slots, long.slotCorrect], [1, 2, 2, 1, 5, 4]);
    assert.equal(outcomes['問題'].kinds.quiz.answered, 1);
    assert.equal(outcomes['外部学習の問題'].kinds.manual.answered, 0);
    const json = JSON.parse(core.exportReport(report, [], 'json'));
    assert.equal(json.records.find(row => row.kind === 'manual').accuracy, null);
    assert.equal(json.outcomes.find(([label]) => label === '穴埋めパターン')[1].kinds.long.slotAccuracy, 80);
    assert.match(core.exportReport(report, [], 'text'), /空欄 出題 5／解答 5／正答 4（80%）/);
});

test('exports selected records only, neutralizes CSV formulas and leaves notes out of pasted summaries', () => {
    const report = core.summarize([raw({ material: '=1+1', note: '非公開メモ' }), raw({ day: day - 1 })], day, day);
    const goals = [core.goalProgress({ scope: 'weekly', minutes: 140 }, 1_800_000, 1 / 7)];
    assert.deepEqual(goals[0], { label: '1週間', targetMinutes: 20, actualMinutes: 30, remainingMinutes: 0, rate: 150 });
    assert.equal(report.records.length, 1);
    assert.match(core.exportReport(report, goals, 'csv'), /"'=1\+1"/);
    assert.match(core.exportReport(report, goals, 'csv'), /非公開メモ/);
    assert.doesNotMatch(core.exportReport(report, goals, 'text'), /非公開メモ|（0%/u);
});

test('reading counts survive CSV export and the last seconds of a target are still shown', () => {
    const record = { ...raw(), source: 'app', kind: 'reading', offered: 3, originals: 2, format: '通史' };
    const report = core.summarize([record], day, day);
    assert.match(core.exportReport(report, [], 'csv'), /"通史","30","3","","","","2"/u);
    const goal = core.goalProgress({ scope: 'daily', minutes: 1 }, 59_999);
    assert.equal(goal.remainingMinutes, 0.1);
    assert.equal(goal.rate, 99);
});

test('UID-specific offline persistence survives reload, lost acknowledgements and disabled sync', async () => {
    let online = false;
    const storage = new MemoryStorage(), backend = fakeCloud();
    const make = uid => store({ storage, uid, backend, online: () => online });
    const row = raw();
    const alice = make('alice');
    alice.save('record', row);
    alice.save('goal', { id: 'daily', minutes: 60, scope: 'daily', name: '' });
    await alice.flush();
    assert.equal(alice.status().state, 'offline');
    assert.equal(make('bob').items('record').length, 0);
    const restored = make('alice');
    assert.equal(restored.items('record').length, 1);
    online = true;
    backend.allowed = false;
    await restored.flush();
    assert.equal(restored.status().state, 'disabled');
    backend.allowed = true;
    backend.loseAck = true;
    await restored.flush();
    assert.equal(restored.status().pending, 2);
    assert.equal(restored.status().state, 'error');
    backend.loseAck = false;
    await restored.flush();
    assert.equal(backend.savedWrites, 2);
    assert.equal(restored.status().pending, 0);
    restored.clearCache();
    assert.equal(restored.items('record').length, 0);
    await restored.load([[day, day]]);
    assert.equal(restored.items('record')[0].id, row.id);
    assert.equal(restored.items('goal')[0].minutes, 60);
});

test('competing edits surface a conflict; explicit resolution or deletion preserves revision order', async () => {
    const backend = fakeCloud();
    const make = () => store({ storage: new MemoryStorage(), uid: 'alice', backend, online: () => true });
    const a = make(), b = make();
    const row = raw();
    a.save('record', row);
    await a.flush();
    await b.load([[day, day]]);
    a.save('record', { ...row, note: 'first device' });
    b.save('record', { ...row, note: 'second device' });
    await a.flush();
    await b.flush();
    assert.equal(b.status().conflicts[0].row.note, 'first device');
    b.resolve('record', row.id, true);
    await b.flush();
    await a.load([[day, day]]);
    assert.equal(a.items('record')[0].note, 'second device');
    assert.equal(a.items('record')[0].revision, 3);
    a.save('record', { ...row, note: '古い画面の編集' }, false, 2);
    await a.flush();
    assert.equal(a.status().conflicts[0].row.note, 'second device');
    b.save('record', { ...row, note: '更新版' });
    await b.flush();
    await a.load([[day, day]]);
    a.resolve('record', row.id, false);
    assert.equal(a.items('record')[0].note, '更新版');
    a.save('record', a.items('record')[0], true);
    await a.flush();
    await b.load([[day, day]]);
    assert.deepEqual(b.items('record'), []);
    const [tombstone] = b.items('record', true);
    assert.deepEqual(Object.keys(tombstone).sort(), ['day', 'deleted', 'id', 'mutation', 'revision', 'source']);
});

test('only the owning restored tab recovers a checkpoint and completion is idempotent', async () => {
    const storage = new MemoryStorage(), backend = fakeCloud();
    const make = () => store({ storage, uid: 'alice', backend, online: () => true });
    const a = make();
    const tracker = core.recorder({ checkpoint: (session, rows) => a.checkpoint(session, rows, 'tab') });
    tracker.start('flow');
    tracker.present(meta, { original: 'one', blanks: 2 });
    tracker.grade(true, 2, 2);
    const b = make();
    b.recover('another');
    assert.equal(b.status().pending, 0);
    b.recover('tab');
    b.recover('tab');
    assert.equal(b.status().pending, 1);
    b.finish(tracker.runId(), tracker.finish());
    assert.equal(b.status().pending, 1);
    await b.flush();
    assert.equal(backend.savedWrites, 1);
});

test('sync and overlapping views share one setting read and one record query', async () => {
    const backend = fakeCloud();
    const local = store({ storage: new MemoryStorage(), uid: 'alice', backend, online: () => true });
    local.save('record', raw());
    await Promise.all([local.load([[day - 29, day]]), local.load([[day - 6, day]])]);
    assert.equal(backend.flagReads, 1);
    assert.equal(backend.listReads, 1);
    assert.equal(backend.savedWrites, 1);
    assert.equal(local.status().pending, 0);
});

test('Rules verification accepts Windows line endings and rejects permission differences', async () => {
    const base = await readFile(new URL('../docs/firestore.history-release.rules', import.meta.url), 'utf8');
    const windows = '\ufeff' + base.trimEnd().replaceAll('\n', '\r\n');
    assert.equal(await buildStudyProgressRules(windows), await buildStudyProgressRules(base));
    await assert.rejects(buildStudyProgressRules(base.replace('request.auth != null', 'true')), /do not match/);
});

test('foreground across JST midnight, active versus idle, suspend, resume and logout', () => {
    const rows = [];
    let elapsed = 0;
    const clock = core.usageRecorder({ wall: () => core.startOf(day) - 5000 + elapsed, monotonic: () => elapsed,
        checkpoint() {}, seal: row => rows.push(row) });
    const step = ms => { elapsed += ms; clock.tick(); };
    clock.foreground(true);
    for (let i = 0; i < 10; i++) step(10000);
    clock.interact();
    step(5000);
    clock.foreground(false);
    step(10000);
    clock.foreground(true);
    step(3600000);
    clock.interact();
    step(10000);
    clock.foreground(false);
    step(10000);
    assert.deepEqual(core.usageTotal(rows, day - 1), { total: 5000, idle: 0 });
    assert.deepEqual(core.usageTotal(rows, day), { total: 110000, idle: 10000 });
    assert.equal(core.usageTotal(rows, day + 1), null);
    assert.deepEqual(core.usageTotal([...rows, ...rows], day), core.usageTotal(rows, day));
    assert.equal(core.summarize([], day, day).total.activeMs, 0);
});

test('offline checkpoints batch after five minutes, survive reload and retry a lost acknowledgement', async () => {
    const storage = new MemoryStorage(), backend = fakeCloud();
    let elapsed = 0, online = false;
    const now = () => core.startOf(day) + elapsed;
    const open = () => store({ uid: 'usage', storage, backend, online: () => online, now });
    const a = open();
    const clock = core.usageRecorder({ wall: now, monotonic: () => elapsed, checkpoint: a.usageCheckpoint, seal: a.sealUsage });
    clock.foreground(true);
    for (let i = 0; i < 31; i++) { elapsed += 10000; clock.tick(); }
    assert.equal(a.status().pending, 1);
    await a.flush();
    assert.equal(backend.savedWrites, 0);
    elapsed += 31000;
    const b = open();
    b.recover('new');
    assert.equal(b.status().pending, 2);
    online = true;
    backend.loseAck = true;
    await b.flush();
    backend.loseAck = false;
    await b.flush();
    assert.equal(backend.savedWrites, 2);
    assert.equal(b.status().pending, 0);
    assert.deepEqual(b.usage(day), { total: 310000, idle: 220000 });
    assert.equal(b.items('record').length, 0);
    assert.equal(store({ storage, uid: 'other' }).usage(day), null);
    b.clearCache();
    assert.equal(b.usage(day), null);
    await b.readUsage(day);
    assert.equal(b.usage(day).total, 310000);
});

test('overlapping study spans count once without dropping answers or changing legacy rows', () => {
    const start = core.startOf(day);
    const a = raw({ source: 'app', kind: 'quiz', answered: 1, correct: 1, activeMs: 10000, spans: [start, start + 10000] });
    const b = { ...a, id: 'b', spans: [start + 5000, start + 15000] };
    const records = [b, a, raw({ source: 'app', kind: 'quiz', activeMs: 500 }), raw({ format: '学校通常授業（集計外）' })];
    const report = core.summarize(records, day, day);
    assert.equal(report.total.activeMs, 15500);
    assert.equal(report.subjects[0][1].kinds.quiz.answered, 2);
    assert.equal(JSON.parse(core.exportReport(report, [], 'json')).total.activeMs, 15500);
    assert.equal(b.activeMs, 10000);
});

test('private sheet refresh replaces dates after errors, edits, late arrivals and deletions, distinguishes missing from zero', async () => {
    const { runInNewContext } = await import('node:vm');
    const code = await readFile(new URL('../integrations/daily/Daily.gs', import.meta.url), 'utf8');
    const api = runInNewContext(code + '\n({columns, updateDays, queryDays})', { StudyProgressCore: core });
    const data = [api.columns];
    const sheet = { getDataRange: () => ({ getDisplayValues: () => data.slice() }), getMaxRows: () => 1000,
        getLastRow: () => data.length, getRange: n => ({ setNumberFormat() {}, setValues: ([values]) => { data[n - 1] = values; } }) };
    const start = core.startOf(day);
    const usage = [{ day, spans: [start, start + 180000], awake: [start, start + 90000] }];
    const rows = [];
    const update = () => api.updateDays(sheet, day, day + 1, name => name === 'studyUsage' ? usage : rows, 'now');
    update();
    assert.equal(data[1][9], 0);
    assert.equal(data[2][9], '');
    assert.equal(data[2][13], '未取得');
    rows.push(raw({ format: '塾' }), raw({ format: '世界史通史' }), raw({ format: '参考書・問題集' }),
        raw({ format: '学校通常授業（集計外）' }), raw({ source: 'app', kind: 'reading', activeMs: 30000 }));
    update();
    assert.deepEqual(Array.from(data[1].slice(1, 8)), [180, 90, 30, 1800, 1800, 1800, 0]);
    assert.equal(data[1][9], 5430);
    assert.equal(data[1][14], 30);
    assert.throws(() => api.updateDays(sheet, day, day, name => {
        if (name === 'studyUsage') throw Error('offline');
        return [];
    }, 'failed'));
    assert.equal(data[1][9], 5430);
    rows[0].activeMs = 60000;
    rows[1].deleted = true;
    rows[2].day++;
    update();
    update();
    assert.equal(data.length, 3);
    assert.equal(data[1][9], 90);
    assert.equal(data[2][9], 1800);
    assert.equal(data[2][1], '');
    assert.equal(data[2][9], core.summarize(rows, day + 1, day + 1).total.activeMs / 1000);
});

test('cloud checkpoints share one record through retries, midnight and finalization', async () => {
    const backend = fakeCloud(), storage = new MemoryStorage();
    const account = store({ storage, uid: 'integration', backend, online: () => true });
    let clock = core.startOf(day + 1) - 5000;
    const tracker = core.recorder({ wall: () => clock, monotonic: () => clock,
        checkpoint: (id, rows) => account.checkpoint(id, rows, 'tab') });
    tracker.start('flow');
    tracker.present({ ...meta, kind: 'reading', format: '配信通史' });
    const session = tracker.runId();
    clock += 10000;
    tracker.tick();
    account.publishDraft(session);
    backend.loseAck = true;
    await account.flush();
    backend.loseAck = false;
    await account.flush();
    assert.equal(backend.savedWrites, 2);
    assert.ok(account.items('record').every(row => row.provisional));
    account.publishDraft(session);
    assert.equal(account.status().pending, 0);
    clock += 1000;
    tracker.foreground(false);
    account.publishDraft(session);
    await account.flush();
    assert.equal(backend.savedWrites, 3);
    account.finish(session, tracker.finish());
    await account.flush();
    assert.equal(account.items('record').length, 2);
    assert.ok(account.items('record').every(row => !row.provisional));
    assert.equal(core.summarize(account.items('record'), day, day + 1).total.app, 11000);
});

test('app reading takes priority over overlapping manual time, preserving stopwatch pauses and daily status', async () => {
    const { runInNewContext } = await import('node:vm');
    const code = await readFile(new URL('../integrations/daily/Daily.gs', import.meta.url), 'utf8');
    const daily = runInNewContext(code + '\ndailyRow', { StudyProgressCore: core });
    const t = core.startOf(day);
    const spans = core.timerSpans([t, t + 40000, t + 160000, t + 185000], 60000);
    assert.deepEqual(spans, [t, t + 40000, t + 160000, t + 180000]);
    const rows = [
        raw({ format: '世界史通史', activeMs: 60000, spans }),
        raw({ format: '塾', activeMs: 60000, spans: [t + 10000, t + 70000] }),
        raw({ format: '配信通史', kind: 'reading', source: 'app', activeMs: 60000,
            provisional: true, spans: [t + 20000, t + 80000] }),
        raw({ format: '学校通常授業（集計外）' })
    ];
    const result = daily(day, rows, [], 'now');
    assert.equal(result[9], 100);
    assert.equal(result[6], 40);
    assert.equal(result[14], 60);
    assert.match(result[13], /未確定/);
    assert.equal(core.summarize(rows, day, day).total.activeMs, 100000);
    delete rows[2].provisional;
    assert.doesNotMatch(daily(day, rows, [], 'later')[13], /未確定/);
});

test('JST scheduled retry preserves previous result and runs a second pre-notification refresh', async () => {
    const { runInNewContext } = await import('node:vm');
    const code = await readFile(new URL('../integrations/daily/Daily.gs', import.meta.url), 'utf8');
    let minute = 5, hour = '00', attempts = 0;
    const properties = new Map([['SHEET_ID', 'test']]);
    const data = [[], [core.dateOf(day), ...Array(11).fill(0), 'previous', '同期済み分', 0]];
    const context = {
        Date: class extends Date { constructor() { super(core.startOf(day + 1)); } },
        Utilities: { formatDate: (_, zone, fmt) => fmt === 'HH' ? hour : fmt === 'mm' ? minute : 'test-' + hour },
        StudyProgressCore: core, PropertiesService: { getUserProperties: () => ({
            getProperty: k => properties.get(k), setProperty: (k, v) => properties.set(k, v)
        }) },
        SpreadsheetApp: { getActiveSpreadsheet: () => ({ getId: () => 'test', getSheetByName: () => ({
            getDataRange: () => ({ getDisplayValues: () => data }),
            getRange: (r, c) => ({ setValue: value => { data[r - 1][c - 1] = value; } })
        }) }) },
        mockSync() { if (++attempts === 1) throw Error('unavailable'); }
    };
    const api = runInNewContext(code + '\nsyncDaily = mockSync; ({ scheduledDaily, columns })', context);
    data[0] = api.columns;
    assert.throws(api.scheduledDaily);
    assert.equal(data[1][12], 'previous');
    assert.match(data[1][13], /再取得失敗/);
    api.scheduledDaily();
    api.scheduledDaily();
    minute = 20;
    api.scheduledDaily();
    hour = '06';
    api.scheduledDaily();
    hour = '12';
    api.scheduledDaily();
    assert.equal(attempts, 4);
});
