import assert from 'node:assert/strict';
import test from 'node:test';
import '../study-progress-core.js';
import '../study-srs.js';

const srs = globalThis.StudySRS;
const time = globalThis.StudyProgressCore;
const start = Date.parse('2026-12-13T23:50:00+09:00');
const firstDay = time.dayOf(start);
const at = day => time.startOf(day) + 3600_000;

test('first exercise, JST boundary and every interval grow exactly once per due day', () => {
    let state = srs.exercise(undefined, true, start);
    assert.equal(state.nextDay, firstDay + 1);
    const sameDay = srs.exercise(state, true, start + 5 * 60_000);
    assert.equal(sameDay.stage, 1);
    assert.equal(sameDay.nextDay, state.nextDay);
    assert.equal(sameDay.correct, 2);
    for (const [stage, interval] of srs.intervals.entries()) {
        if (stage < 2) continue;
        const day = state.nextDay;
        state = srs.exercise(state, true, at(day));
        assert.equal(state.stage, stage);
        assert.equal(state.nextDay, day + interval);
    }
    assert.equal(srs.exercise(state, true, at(state.nextDay)).stage, 7);
});

test('an incorrect answer schedules same-day relearning and success schedules tomorrow', () => {
    let state = { stage: 4, nextDay: firstDay, lastExerciseAt: at(firstDay - 14), streak: 4 };
    state = srs.exercise(state, false, start);
    assert.equal(state.stage, 0);
    assert.equal(state.nextDay, firstDay);
    assert.equal(state.streak, 0);
    state = srs.exercise(state, true, start + 1000);
    assert.equal(state.stage, 1);
    assert.equal(state.nextDay, firstDay + 1);
    assert.equal(srs.exercise(state, true, start + 2000).stage, 1);
});

test('self assessment only creates same-day work and never changes exercise stats or advances a stage', () => {
    let state = srs.assess(undefined, true, start);
    assert.equal(state.stage, 0);
    assert.equal(state.nextDay, firstDay);
    assert.equal(state.correct, undefined);
    state = srs.exercise(state, true, start + 1000);
    assert.equal(state.stage, 1);
    state = srs.assess(state, true, start + 2000);
    assert.equal(state.stage, 1);
    assert.equal(state.nextDay, firstDay + 1);
    state = srs.assess(state, false, start + 3000);
    assert.equal(state.stage, 0);
    assert.equal(state.nextDay, firstDay);
    const late = srs.exercise(state, true, start + 1500);
    assert.equal(late.correct, 2);
    assert.equal(late.nextDay, firstDay);
    assert.equal(srs.assess(state, true, start + 2500), state);
});

test('prioritization orders overdue, due, recent weakness and new, with separate limits and carryover', () => {
    const candidates = ['new1', 'older', 'today', 'new2', 'future', 'recent', 'late'];
    const states = {
        older: { nextDay: firstDay - 3, stage: 4 }, today: { nextDay: firstDay, stage: 1 },
        future: { firstStudiedDay: firstDay - 1, nextDay: firstDay + 4, stage: 2, lastCorrect: true },
        recent: { memory: 'learning' }, late: { nextDay: firstDay - 1, stage: 1 }
    };
    const select = config => srs.select(candidates, item => states[item], { day: firstDay, ...config });
    assert.deepEqual(select({ newLimit: 1, reviewLimit: 3 }), ['older', 'late', 'today', 'new1']);
    assert.deepEqual(select({ newLimit: 2, newDone: 1, reviewLimit: 4 }), ['older', 'late', 'today', 'recent', 'new1']);
    assert.deepEqual(select({ dueOnly: true, reviewLimit: 30 }), ['older', 'late', 'today']);
    assert.deepEqual(select({ day: firstDay + 1, dueOnly: true, reviewLimit: 1 }), ['older']);
    assert.deepEqual(srs.limits({ newLimit: '0', reviewLimit: '-1' }), { newLimit: 0, reviewLimit: 30 });
});

test('retention requires a recent streak and a future review, and legacy counters never imply a schedule', () => {
    const retained = { stage: 4, nextDay: firstDay + 1, lastCorrect: true, streak: 3 };
    assert.equal(srs.retained(retained, firstDay), true);
    assert.equal(srs.retained(retained, firstDay + 1), false);
    assert.equal(srs.retained({ stage: 6, correct: 100, wrong: 0 }, firstDay), false);
    assert.equal(srs.due(undefined, firstDay), false);
});

test('a newer correct answer clears the recommendation in either sync order, preserving self assessment', () => {
    const recommend = (state, day = firstDay) => srs.select(['card'], () => state, { day });
    for (const reverse of [false, true]) {
        let state = reverse
            ? srs.assess(srs.exercise(undefined, true, start + 1000), false, start)
            : srs.exercise(srs.assess(undefined, false, start), true, start + 1000);
        assert.equal(state.memory, 'learning');
        assert.equal(state.assessedAt, start);
        assert.equal(state.nextDay, firstDay + 1);
        assert.deepEqual(recommend(state), []);
        assert.deepEqual(recommend(state, firstDay + 1), ['card']);
        for (let i = 0; i < 3; i++) state = srs.exercise(state, true, at(state.nextDay));
        assert.ok(srs.retained(state, state.nextDay - 1));
        assert.deepEqual(recommend(state, state.nextDay - 1), []);
    }
});

test('newer or simultaneous difficulty remains actionable regardless of delivery order', () => {
    for (const assessmentAt of [start, start + 1000]) {
        const states = [
            srs.assess(srs.exercise(undefined, true, start), false, assessmentAt),
            srs.exercise(srs.assess(undefined, false, assessmentAt), true, start)
        ];
        for (const state of states) {
            assert.equal(state.correct, 1);
            assert.equal(state.nextDay, firstDay);
            assert.equal(state.stage, 0);
            assert.deepEqual(srs.select(['card'], () => state, { day: firstDay }), ['card']);
            assert.equal(srs.retained(state, firstDay), false);
        }
    }
});
