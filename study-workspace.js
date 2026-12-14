(function (root) {
    'use strict';

    function database(storage = root.indexedDB) {
        let opening;
        function open() {
            if (!opening) opening = new Promise((resolve, reject) => {
                const request = storage.open('vocabulary-study-v1', 1);
                request.onupgradeneeded = () => {
                    request.result.createObjectStore('accounts');
                    request.result.createObjectStore('publicSheets');
                };
                request.onsuccess = () => resolve(request.result);
                request.onerror = request.onblocked = () => reject(new Error('端末の学習ストレージを開けません。'));
            }).catch(error => { opening = undefined; throw error; });
            return opening;
        }

        async function access(store, key, update) {
            const db = await open();
            return new Promise((resolve, reject) => {
                const tx = db.transaction(store, update ? 'readwrite' : 'readonly');
                const target = tx.objectStore(store);
                const read = target.get(key);
                let result, failure;
                read.onsuccess = () => {
                    try {
                        const value = read.result;
                        if (!update) { result = value; return; }
                        const change = update(value);
                        result = change.result;
                        if (change.value !== undefined) target.put(change.value, key);
                    } catch (error) {
                        failure = error;
                        tx.abort();
                    }
                };
                tx.oncomplete = () => resolve(result);
                tx.onabort = tx.onerror = () => reject(failure ?? tx.error ?? new Error('端末への保存に失敗しました。'));
            });
        }

        function account(uid, update) {
            if (!uid) return Promise.reject(new Error('Account required.'));
            if (!update) return access('accounts', uid);
            return access('accounts', uid, (value = {
                writer: root.StudyProgressCore.id(), sequence: 0, pending: [], sessions: {}, dropped: 0
            }) => ({ value, result: update(value) }));
        }

        return {
            account,
            publicSheet(key, rows) {
                return access('publicSheets', key, rows === undefined ? undefined : () => ({ value: rows }));
            }
        };
    }

    function questionRef(word) {
        return word.historyId ? JSON.stringify(['history_questions', word.historyId, word.contentVersion])
            : JSON.stringify([word.materialId, word.id, word.contentVersion]);
    }

    function sessionPlan(words, config) {
        return { ...config, questions: words.map(questionRef),
            position: 0, results: {}, updatedAt: Date.now() };
    }

    function restore(plan, words) {
        const available = new Map(words.map(word => [questionRef(word), word]));
        const entries = plan.questions.flatMap((key, step) => available.has(key) ? [{ word: available.get(key), step }] : []);
        const index = entries.findIndex(({ step }) => step >= plan.position && !Object.hasOwn(plan.results, step));
        return { entries, index, removed: plan.questions.length - entries.length };
    }

    function addAction(state, action, checkpoint) {
        if (checkpoint) {
            const plan = state.sessions[checkpoint.id];
            if (!plan || !Number.isInteger(checkpoint.step) || checkpoint.step < plan.position ||
                plan.questions[checkpoint.step] !== questionRef(action.word) || Object.hasOwn(plan.results, checkpoint.step)) return false;
            plan.results[checkpoint.step] = checkpoint.result;
            plan.position = checkpoint.step + 1;
            plan.updatedAt = action.at;
        }
        if (action.sync !== false) state.pending.push({ ...action, sequence: ++state.sequence });
        return true;
    }

    function advance(state, id, step) {
        const plan = state.sessions[id];
        if (plan && step > plan.position) {
            plan.position = step;
            plan.updatedAt = Date.now();
        }
    }

    function sequenceDecision(previous, next) {
        if (!Number.isSafeInteger(previous) || previous < 0 || !Number.isSafeInteger(next) || next < 1) {
            throw new Error('Invalid study action sequence.');
        }
        if (previous >= next) return 'saved';
        if (previous + 1 === next) return 'apply';
        throw new Error('A previous study action is pending.');
    }

    root.StudyWorkspace = { database, questionRef, sessionPlan, restore, addAction, advance, sequenceDecision };
})(typeof window === 'undefined' ? globalThis : window);
