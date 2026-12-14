import assert from 'node:assert/strict';
import test from 'node:test';
import '../study-workspace.js';

const model = globalThis.StudyWorkspace;
const a = { materialId: 'sheet-a', id: 7, contentVersion: 'first', identityVersion: 'first' };
const b = { materialId: 'sheet-b', id: 7, contentVersion: 'first', identityVersion: 'first' };
const c = { materialId: 'sheet-a', id: 8, contentVersion: 'next', identityVersion: 'next' };

test('checkpoint and outbox advance together, and competing submissions count once', () => {
    const plan = model.sessionPlan([a, b, c], { id: 'checkpoint', activity: 'quiz', format: 'frontToBack' });
    const state = { sessions: { checkpoint: plan }, sequence: 4, pending: [] };
    const first = { word: a, correct: true, at: 1000 };
    const result = { id: 'checkpoint', step: 0, result: { correct: true } };
    assert.equal(model.addAction(state, first, result), true);
    assert.equal(model.addAction(state, first, result), false);
    assert.equal(model.addAction(state, { word: c, correct: true, at: 2000 }, { ...result, step: 1 }), false);
    assert.equal(plan.position, 1);
    assert.equal(state.pending.length, 1);
    assert.equal(state.pending[0].sequence, 5);
    assert.equal(model.sequenceDecision(4, 5), 'apply');
    assert.equal(model.sequenceDecision(5, 5), 'saved');
    assert.throws(() => model.sequenceDecision(2, 5), /previous/);
});

test('resume keeps source-sheet identity and original order, omitting changed or absent questions', () => {
    const plan = model.sessionPlan([a, b, c], { id: 'checkpoint', activity: 'memory', format: 'backToFront' });
    model.advance({ sessions: { checkpoint: plan } }, 'checkpoint', 1);
    const ready = model.restore(plan, [c, { ...b, contentVersion: 'new' }, a]);
    assert.equal(ready.removed, 1);
    assert.deepEqual(ready.entries.map(row => row.word), [a, c]);
    assert.deepEqual(ready.entries.map(row => row.step), [0, 2]);
    assert.equal(ready.index, 1);
    assert.notEqual(model.questionRef(a), model.questionRef(b));
});
