(function (root) {
    'use strict';

    const intervals = Object.freeze([0, 1, 3, 7, 14, 30, 60, 90]);
    const version = 1;
    const defaultLimits = Object.freeze({ newLimit: 20, reviewLimit: 30 });
    const directions = Object.freeze(['frontToBack', 'backToFront']);
    const dayOf = time => root.StudyProgressCore.dayOf(time);
    const stageOf = state => Number.isInteger(state.stage) && intervals[state.stage] !== undefined ? state.stage : 0;
    const started = state => Number.isInteger(state?.firstStudiedDay);
    const due = (state, day) => Number.isInteger(state?.nextDay) && state.nextDay <= day;
    const needsPractice = state => state?.memory === 'learning' &&
        (state.assessedAt ?? -Infinity) >= (state.lastExerciseAt ?? -Infinity);

    function base(state, at) {
        const day = dayOf(at);
        return { ...state, schedulerVersion: version,
            firstStudiedDay: Math.min(state.firstStudiedDay ?? day, day),
            lastStudiedAt: Math.max(state.lastStudiedAt ?? at, at) };
    }

    function assess(state = {}, remembered, at) {
        if ((state.assessedAt ?? -Infinity) > at) return state;
        const next = { ...base(state, at), memory: remembered ? 'known' : 'learning', assessedAt: at };
        if (!Number.isInteger(state.nextDay) || (!remembered && at >= (state.lastExerciseAt ?? -Infinity))) {
            Object.assign(next, { stage: 0, nextDay: dayOf(at) });
        }
        return next;
    }

    function exercise(state = {}, correct, at) {
        const day = dayOf(at);
        const next = { ...base(state, at),
            correct: (state.correct ?? 0) + Number(correct), wrong: (state.wrong ?? 0) + Number(!correct) };
        if ((state.lastExerciseAt ?? -Infinity) > at) return next;
        next.lastExerciseAt = at;
        next.lastCorrect = correct;
        next.streak = correct ? (state.streak ?? 0) + 1 : 0;
        // A delayed exercise cannot cancel a later self assessment that requested same-day relearning.
        if (needsPractice(next)) return next;
        if (!correct) return { ...next, stage: 0, nextDay: day };
        if (!Number.isInteger(state.nextDay) || (due(state, day) && stageOf(state) === 0)) {
            return { ...next, stage: 1, nextDay: day + intervals[1] };
        }
        if (due(state, day) && (!state.lastExerciseAt || dayOf(state.lastExerciseAt) < day)) {
            const stage = Math.min(stageOf(state) + 1, intervals.length - 1);
            return { ...next, stage, nextDay: day + intervals[stage] };
        }
        return next;
    }

    const retained = (state, day) => Boolean(state && stageOf(state) >= 4 && !needsPractice(state) &&
        state.lastCorrect === true && state.streak >= 3 && Number.isInteger(state.nextDay) && state.nextDay > day);

    function limits(value = {}) {
        return Object.fromEntries(Object.entries(defaultLimits).map(([key, fallback]) => {
            const parsed = Number(value[key]);
            return [key, value[key] !== '' && value[key] != null && Number.isInteger(parsed) && parsed >= 0 && parsed <= 200
                ? parsed : fallback];
        }));
    }

    function select(items, stateOf, { day, dueOnly = false, newLimit = 20, reviewLimit = 30, newDone = 0 } = {}) {
        const ranked = [];
        for (const [order, item] of items.entries()) {
            const state = stateOf(item);
            let priority;
            if (due(state, day)) priority = state.nextDay < day ? 0 : 1;
            else if (!dueOnly && (needsPractice(state) || state?.lastCorrect === false)) priority = 2;
            else if (!dueOnly && !started(state)) priority = 3;
            else continue;
            ranked.push({ item, order, priority, day: state?.nextDay ?? Infinity, stage: stageOf(state ?? {}), streak: state?.streak ?? 0 });
        }
        ranked.sort((a, b) => a.priority - b.priority || a.day - b.day || a.stage - b.stage || a.streak - b.streak || a.order - b.order);
        const caps = limits({ newLimit, reviewLimit });
        let newLeft = Math.max(0, caps.newLimit - newDone), reviewLeft = caps.reviewLimit;
        return ranked.filter(row => row.priority === 3 ? newLeft-- > 0 : reviewLeft-- > 0).map(row => row.item);
    }

    root.StudySRS = { intervals, version, defaultLimits, directions, limits, assess, exercise, select, started, due, retained };
})(typeof window === 'undefined' ? globalThis : window);
