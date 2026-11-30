import assert from 'node:assert/strict';
import { test } from 'node:test';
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
