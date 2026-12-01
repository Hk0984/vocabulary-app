import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../history-flow-v2-history.js';

const core = HistoryFlowV2History;

test('one attempt contains only stable grading metadata and no answers', () => {
    const raw = { id: 'a', difficulty: 'basic', knowledge_ids: ['event'] };
    const exercise = { passage: { id: 'p', revision: 2, unit_id: 'unit', blanks: [raw] },
        pattern: { id: 'p1', difficulty: 'standard' }, blanks: [{ id: 'a', format: 'text' }] };
    const grade = { correct: 0, total: 1, perfect: false, results: [
        { id: 'a', attribute: 'concept/event', knowledge_ids: ['event'], correct: false, answer: 'Answer', given: 'RawPrivate' }
    ] };
    const result = core.attempt(exercise, grade, { attemptId: 'attempt', generation: 3, mode: 'weak' });
    assert.equal(result.attemptId, 'attempt');
    assert.deepEqual(core.decodeSlots(result.slots)[0], { blankId: 'a', knowledgeIds: ['event'], attribute: 'concept/event',
        correct: false, format: 'text', difficulty: 'basic', hintUsed: false });
    assert.doesNotMatch(JSON.stringify(result), /RawPrivate|Answer/);
});

test('create acknowledgement loss is reconciled and content collisions fail closed', async () => {
    const pending = { attemptId: 't', generation: 1, slots: [{ correct: true }] };
    let writes = 0, reads = 0;
    const backend = { async create() { writes++; throw new Error('lost'); },
        async read() { reads++; return { ...pending, createdAt: 'server' }; } };
    await core.persist(backend, 'uid', pending);
    assert.equal(writes, 1);
    assert.equal(reads, 1);
    backend.read = async () => ({ ...pending, generation: 2 });
    await assert.rejects(core.persist(backend, 'uid', pending), /異なる内容/);
    backend.read = async () => null;
    backend.create = async () => { if (++writes === 3) throw new Error('write did not occur'); };
    await core.persist(backend, 'uid', pending);
    assert.equal(writes, 4);
});

test('outbox survives restart and keeps per-attempt keys separate across tabs and UIDs', () => {
    const map = new Map();
    const storage = { get length() { return map.size; }, key: index => [...map.keys()][index],
        getItem: key => map.get(key), setItem: (key, value) => map.set(key, value), removeItem: key => map.delete(key) };
    const a = core.outbox(storage);
    const b = core.outbox(storage);
    assert.equal(a.put('alice', { attemptId: 'first' }), true);
    b.put('alice', { attemptId: 'second' });
    b.put('bob', { attemptId: 'third' });
    const reload = core.outbox(storage);
    assert.deepEqual(reload.get('alice').map(attempt => attempt.attemptId), ['first', 'second']);
    reload.drop('alice', 'first');
    assert.deepEqual(reload.get('alice').map(attempt => attempt.attemptId), ['second']);
    assert.deepEqual(reload.get('bob').map(attempt => attempt.attemptId), ['third']);
});

test('history tracks recent current revisions and favors a different passage and a text format', () => {
    const catalog = [{ id: 'a', revision: 2 }, { id: 'b', revision: 1 }, { id: 'c', revision: 1 }];
    const slot = { blankId: 'term', knowledgeIds: ['event', 'event'], attribute: 'concept/event', format: 'choice', correct: false };
    const current = { attemptId: 'unique', at: 3, passageId: 'a', unitId: 'unit', patternId: 'first',
        revision: 2, slots: [slot], perfect: false, totalSlots: 1, correctCount: 0 };
    const report = core.summarize([{ ...current, revision: 1, at: 1 }, current], catalog);
    assert.equal(report.archived, 1);
    assert.equal(report.knowledge.get('event').total, 1);
    assert.deepEqual(report.untouched.map(passage => passage.id), ['b', 'c']);
    const index = [
        { id: 'a', patterns: [{ id: 'second', slots: [{ ...slot, format: 'text' }] }] },
        { id: 'b', patterns: [{ id: 'other', slots: [slot] }, { id: 'written', slots: [{ ...slot, format: 'text' }] }] },
        { id: 'c', patterns: [{ id: 'unrelated', slots: [{ ...slot, knowledgeIds: ['unrelated'] }] }] }
    ];
    assert.deepEqual(core.recommendation(report, index), { passageId: 'b', patternId: 'written', tier: 0, text: true });
    assert.equal(core.recommendation(report, index.slice(0, 1)).patternId, 'second');
});

test('current-revision analysis separates registered classifications, observation kinds and skill from format', () => {
    const slot = { blankId: 'cause', knowledgeIds: ['policy', 'policy'], attribute: 'relation/cause',
        format: 'choice', difficulty: 'standard', hintUsed: false, correct: false };
    const a = { attemptId: 'a1', at: 10, passageId: 'a', unitId: 'asia', patternId: 'first',
        revision: 2, slots: [slot, { ...slot, blankId: 'result', attribute: 'relation/result', correct: true }],
        perfect: false, totalSlots: 2, correctCount: 1 };
    const a2 = { ...a, attemptId: 'a2', at: 20, slots: [{ ...slot, hintUsed: true, correct: true }],
        perfect: true, totalSlots: 1, correctCount: 1 };
    const entries = [{ id: 'a', revision: 2, area_codes: 'geo.east;geo.east;geo.south', period_codes: 'early_modern' },
        { id: 'b', revision: 1 }];
    const r = core.summarize([a2, a, { ...a, revision: 1 }], entries);
    assert.equal(r.knowledge.get('policy').correct, 1.5);
    assert.equal(r.knowledge.get('policy').total, 2);
    assert.deepEqual([...r.regions].map(([id, score]) => [id, score.correct, score.total]),
        [['geo.east', 2, 3], ['geo.south', 2, 3]]);
    assert.equal(r.periods.get('early_modern').last, 20);
    assert.equal(r.difficulty.get('standard').total, 3);
    assert.equal(r.attemptKinds.get('first_observed').total, 2);
    assert.equal(r.attemptKinds.get('retry').total, 1);
    assert.equal(r.hints.get('used').total, 1);
    assert.equal(r.attributes.get('relation/result').total, 1);
    assert.equal(r.formats.get('choice').total, 3);
    assert.deepEqual(r.status.reviewed.map(entry => entry.id), ['a']);
    assert.deepEqual(r.status.untouched.map(entry => entry.id), ['b']);
    assert.deepEqual(core.assess(r.knowledge.get('policy')), { state: 'insufficient', estimate: null });
    assert.deepEqual(core.assess({ correct: 2, total: 3 }), { state: 'weak', estimate: 4 / 7 });
    assert.equal(core.assess({ correct: 3, total: 3 }).state, 'observed');
    assert.equal(core.assess({ correct: 3, total: 3 }, { minimum: 4 }).state, 'insufficient');
});

test('up to 500 passages preserve knowledge transfer and prioritize the missed relation', () => {
    const miss = { blankId: 'purpose', knowledgeIds: ['reform'], attribute: 'relation/purpose', format: 'choice', correct: false };
    const trial = { attemptId: 'last', at: 1, passageId: 'p0', revision: 1, patternId: 'original',
        totalSlots: 1, correctCount: 0, perfect: false, unitId: 'unit', slots: [miss] };
    const sizes = [15, 50, 100, 300, 500];
    for (const size of sizes) {
        const entries = Array.from({ length: size }, (_, i) => ({ id: 'p' + i, revision: 1 }));
        const index = entries.map(entry => ({ ...entry, patterns: Array.from({ length: 5 }, (_, i) => ({
            id: 'p' + i, slots: [{ ...miss, format: 'text', attribute: 'concept/term',
                knowledgeIds: entry.id === 'p0' || entry.id === 'p1' ? ['reform'] : ['unrelated'] }]
        })) }));
        index.at(-1).patterns[4].slots = [{ ...miss, format: 'text' }];
        const report = core.summarize([trial], entries);
        const start = performance.now();
        assert.deepEqual(core.recommendation(report, index), { passageId: entries.at(-1).id, patternId: 'p4', tier: 0, text: true });
        assert.ok(performance.now() - start < 1000);
    }
});

test('production transport waits for the server switch and preserves UID-scoped pending results across a stop', async () => {
    const calls = [], watches = [], storage = new Map();
    const document = { getElementById: () => ({ style: { display: '' } }) };
    const window = { isSecureContext: true, HistoryFlowV2History: core, document, addEventListener() {},
        crypto: { randomUUID: () => 'pilot_attempt' },
        localStorage: { get length() { return storage.size; }, key: i => [...storage.keys()][i],
            getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value),
            removeItem: key => storage.delete(key) } };
    vm.runInNewContext(await readFile(new URL('../history-flow-v2-client.js', import.meta.url), 'utf8'),
        { window, setTimeout, clearTimeout });
    let authChanged;
    const app = { options: { projectId: 'emulator-test-fixture' } };
    const user = uid => ({ uid, email: uid + '@example.test', providerData: [{ providerId: 'password' }] });
    const auth = { app, currentUser: user('ordinary'), onAuthStateChanged(handler) { authChanged = handler; } };
    const userPath = uid => ({ collection(name) {
        return { doc(id) {
            return {
                async get(options) {
                    calls.push([uid, name, id, 'get', options.source]);
                    return { exists: true, data: () => ({ generation: 0, resetting: false }) };
                },
                async set() { calls.push([uid, name, id, 'create']); throw new Error('offline'); }
            };
        } };
    } });
    const db = { app, collection(name) {
        if (name === 'users') return { doc: userPath };
        assert.equal(name, 'historyFlowSettings');
        return { doc(id) { return { onSnapshot(options, accept) {
            assert.equal(options.includeMetadataChanges, true);
            const watch = { id, accept, closed: false };
            watches.push(watch);
            return () => { watch.closed = true; };
        } }; } };
    } };
    const { productionHistory } = window.HistoryFlowV2Client;
    assert.equal(productionHistory(auth, db, () => null, 'wrong-project'), undefined);
    const history = productionHistory(auth, db, () => null, app.options.projectId);
    const reports = [];
    history.observe(status => reports.push(status));
    authChanged();
    assert.equal(watches.length, 0, 'ordinary application screens make no settings reads');
    history.open();
    assert.equal(watches[0].id, 'global');
    const on = { enabled: true };
    const snapshot = (data, metadata = {}) => ({ metadata, data: () => data });
    for (const state of [snapshot(on, { fromCache: true }), snapshot(on, { hasPendingWrites: true }),
        snapshot(undefined), snapshot({ enabled: 'true' }), snapshot({ enabled: true, extra: true })]) {
        watches[0].accept(state);
        assert.equal(history.capture(), null);
    }
    assert.deepEqual(calls, []);
    assert.equal(watches[0].closed, false);

    const flush = () => new Promise(resolve => setImmediate(resolve));
    watches[0].accept(snapshot(on));
    await flush();
    assert.equal(history.capture().uid, 'ordinary');
    assert.deepEqual(calls[0], ['ordinary', 'historyFlowControl', 'state', 'get', 'server']);
    const ticket = history.capture();
    await history.save(ticket, { attemptId: ticket.attemptId, generation: 0, correctCount: 1, totalSlots: 2 });
    const pendingKey = 'history-flow-v2-pilot-pending:ordinary:pilot_attempt';
    assert.equal(storage.has(pendingKey), true);

    watches[0].accept(snapshot({ enabled: false }));
    assert.equal(watches[0].closed, false);
    assert.equal(history.capture(), null);
    assert.equal(reports.at(-1).uid, null);
    assert.equal(reports.at(-1).pending, 0);
    assert.equal(storage.has(pendingKey), true);

    watches[0].accept(snapshot(on));
    await flush();
    assert.equal(history.capture().uid, 'ordinary');
    assert.equal(reports.at(-1).pending, 1);

    auth.currentUser = user('new_user');
    authChanged();
    assert.equal(watches[0].closed, true);
    watches[0].accept(snapshot(on));
    assert.equal(history.capture(), null);
    watches[1].accept(snapshot(on));
    await flush();
    assert.equal(history.capture().uid, 'new_user');
    assert.equal(reports.at(-1).pending, 0);
    assert.equal(calls.filter(([uid, , , action]) => uid === 'new_user' && action === 'create').length, 0);

    auth.currentUser = { ...user('guest'), isAnonymous: true };
    authChanged();
    assert.equal(watches.length, 2);
    watches[1].accept(snapshot(on));
    assert.equal(history.capture(), null);
});
