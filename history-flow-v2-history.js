(function (root) {
    'use strict';

    const demoProject = 'demo-vocab-app-security';
    const syncError = '履歴を保存できませんでした。採点結果を表示したまま再試行できます。';
    const idOrder = (a, b) => a < b ? -1 : a > b ? 1 : 0;
    const weaknessDefaults = Object.freeze({ minimum: 3, threshold: 0.7 });

    function attempt(exercise, grade, { attemptId, generation, mode }) {
        const { passage, pattern, blanks } = exercise;
        const source = new Map(passage.blanks.map(blank => [blank.id, blank]));
        const formats = new Map(blanks.map(blank => [blank.id, blank.format]));
        return {
            attemptId, schemaVersion: 1, generation, passageId: passage.id, revision: passage.revision,
            unitId: passage.unit_id, patternId: pattern.id, difficulty: pattern.difficulty, mode,
            hintUsed: false, correctCount: grade.correct, totalSlots: grade.total, perfect: grade.perfect,
            slots: grade.results.map(result => [
                result.id, result.attribute, formats.get(result.id), source.get(result.id).difficulty,
                result.correct ? 'c1' : 'c0', 'h0', [...new Set(result.knowledge_ids)].join('|')
            ].join(':')).join(';')
        };
    }

    function decodeSlots(fields) {
        return fields.split(';').map(record => {
            const [blankId, attribute, format, difficulty, correct, hint, knowledge] = record.split(':');
            return { blankId, attribute, format, difficulty, correct: correct === 'c1', hintUsed: hint === 'h1',
                knowledgeIds: knowledge ? knowledge.split('|') : [] };
        });
    }

    function canonical(value) {
        if (Array.isArray(value)) return value.map(canonical);
        if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort()
            .map(key => [key, canonical(value[key])]));
        return value;
    }

    function sameAttempt(stored, pending) {
        if (!stored) return false;
        const { createdAt, ...payload } = stored;
        return JSON.stringify(canonical(payload)) === JSON.stringify(canonical(pending));
    }

    async function persist(backend, uid, pending) {
        try {
            await backend.create(uid, pending);
        } catch (error) {
            // A lost acknowledgement and a create-only Rules denial can both be a completed save.
            let stored;
            try { stored = await backend.read(uid, pending.attemptId); }
            catch (_) { throw error; }
            if (sameAttempt(stored, pending)) return;
            if (stored) throw new Error('異なる内容の試行IDが既に保存されています。');
            await backend.create(uid, pending);
        }
    }

    function outbox(storage, namespace = 'history-flow-v2-demo-pending:') {
        const memory = new Map();
        const prefix = uid => namespace + uid + ':';
        return {
            put(uid, data) {
                const key = prefix(uid) + data.attemptId;
                memory.set(key, data);
                try {
                    storage.setItem(key, JSON.stringify(data));
                    return true;
                } catch (_) { return false; }
            },
            get(uid) {
                const start = prefix(uid);
                const results = new Map();
                try {
                    for (let i = 0; i < storage.length; i += 1) {
                        const key = storage.key(i);
                        if (!key?.startsWith(start)) continue;
                        try {
                            const data = JSON.parse(storage.getItem(key));
                            if (data?.attemptId === key.slice(start.length)) results.set(key, data);
                        } catch (_) { /* Unreadable local record. */ }
                    }
                } catch (_) { /* In-memory retry remains available. */ }
                for (const [key, data] of memory) if (key.startsWith(start)) results.set(key, data);
                return [...results.values()];
            },
            drop(uid, id) {
                const key = prefix(uid) + id;
                memory.delete(key);
                try { storage.removeItem(key); } catch (_) { /* Storage is unavailable. */ }
            }
        };
    }

    function observe(map, id, correct, total, at) {
        const score = map.get(id) || { id, correct: 0, total: 0, last: 0 };
        score.correct += correct;
        score.total += total;
        score.last = Math.max(score.last, at);
        map.set(id, score);
        return score;
    }

    function summarize(attempts, entries) {
        const catalog = new Map(entries.map(item => [item.id, item]));
        const result = Object.fromEntries(['passages', 'units', 'regions', 'periods', 'blanks', 'knowledge',
            'attributes', 'formats', 'difficulty', 'attemptKinds', 'hints']
            .map(key => [key, new Map()]));
        const latest = new Map();
        const priorMisses = new Set();
        const perfect = { correct: 0, total: 0 };
        let archived = 0;
        for (const item of [...attempts].sort((a, b) => a.at - b.at || idOrder(b.attemptId, a.attemptId))) {
            const entry = catalog.get(item.passageId);
            if (entry?.revision !== item.revision) {
                archived += 1;
                continue;
            }
            const kind = latest.has(item.passageId) ? 'retry' : 'first_observed';
            latest.set(item.passageId, item);
            if (!item.perfect) priorMisses.add(item.passageId);
            perfect.correct += Number(item.perfect);
            perfect.total += 1;
            const passage = observe(result.passages, item.passageId, item.correctCount, item.totalSlots, item.at);
            passage.perfect = (passage.perfect ?? 0) + Number(item.perfect);
            passage.attempts = (passage.attempts ?? 0) + 1;
            observe(result.units, item.unitId, item.correctCount, item.totalSlots, item.at);
            for (const [group, field] of [['regions', 'area_codes'], ['periods', 'period_codes']]) {
                for (const code of new Set((entry[field] || '').split(';').filter(Boolean))) {
                    observe(result[group], code, item.correctCount, item.totalSlots, item.at);
                }
            }
            observe(result.attemptKinds, kind, item.correctCount, item.totalSlots, item.at);
            const knowledge = new Map();
            for (const slot of item.slots) {
                const correct = Number(slot.correct);
                observe(result.blanks, item.passageId + '/' + slot.blankId, correct, 1, item.at);
                observe(result.attributes, slot.attribute, correct, 1, item.at);
                observe(result.formats, slot.format, correct, 1, item.at);
                if (slot.difficulty) observe(result.difficulty, slot.difficulty, correct, 1, item.at);
                if (typeof slot.hintUsed === 'boolean') observe(result.hints, slot.hintUsed ? 'used' : 'unused', correct, 1, item.at);
                for (const id of new Set(slot.knowledgeIds)) observe(knowledge, id, correct, 1, item.at);
            }
            for (const group of knowledge.values()) observe(result.knowledge, group.id, group.correct / group.total, 1, item.at);
        }
        const status = Object.fromEntries(['untouched', 'incorrect', 'reviewed', 'correct'].map(key => [key, []]));
        for (const entry of entries) {
            const attempt = latest.get(entry.id);
            const key = !attempt ? 'untouched' : !attempt.perfect ? 'incorrect' : priorMisses.has(entry.id) ? 'reviewed' : 'correct';
            status[key].push(entry);
        }
        return { ...result, latest, archived, perfect, status, untouched: status.untouched };
    }

    function assess(score, { minimum = weaknessDefaults.minimum, threshold = weaknessDefaults.threshold } = {}) {
        if (!score || score.total < minimum) return { state: 'insufficient', estimate: null };
        const estimate = (score.correct + 2) / (score.total + 4);
        return { state: estimate < threshold ? 'weak' : 'observed', estimate };
    }

    function recommendation(summary, candidates, settings) {
        const priority = item => Math.min(1, ...item.slots.filter(slot => !slot.correct).flatMap(slot =>
            [summary.attributes.get(slot.attribute), ...slot.knowledgeIds.map(id => summary.knowledge.get(id))]
                .map(score => assess(score, settings)).filter(score => score.state === 'weak').map(score => score.estimate)));
        const input = [...summary.latest.values()].filter(item => !item.perfect)
            .map(item => ({ item, value: priority(item) }))
            .sort((a, b) => a.value - b.value || b.item.at - a.item.at || idOrder(a.item.passageId, b.item.passageId))[0]?.item;
        if (!input) return null;
        const misses = input.slots.filter(slot => !slot.correct);
        const ids = new Set(misses.flatMap(slot => slot.knowledgeIds));
        const needsTransfer = (slot, miss) => slot.format !== miss.format && miss.knowledgeIds.some(id => slot.knowledgeIds.includes(id));
        const sameContext = (slot, miss) => slot.attribute === miss.attribute && miss.knowledgeIds.some(id => slot.knowledgeIds.includes(id));
        const choices = candidates.flatMap(entry => entry.patterns.map(pattern => {
            const matches = pattern.slots.filter(slot => slot.knowledgeIds.some(id => ids.has(id)));
            if (entry.id !== input.passageId && !matches.length) return null;
            const context = matches.some(slot => misses.some(miss => sameContext(slot, miss)));
            const transfer = matches.some(slot => misses.some(miss => needsTransfer(slot, miss)));
            const text = matches.some(slot => slot.format === 'text' && misses.some(miss => needsTransfer(slot, miss)));
            const tier = entry.id !== input.passageId ? 0 : pattern.id !== input.patternId ? 1 : 2;
            return { passageId: entry.id, patternId: pattern.id, tier, text, context, transfer };
        })).filter(Boolean);
        const best = choices.sort((a, b) => a.tier - b.tier || Number(b.context) - Number(a.context) ||
            Number(b.transfer) - Number(a.transfer) || Number(b.text) - Number(a.text) ||
            idOrder(a.passageId, b.passageId) || idOrder(a.patternId, b.patternId))[0];
        return best ? { passageId: best.passageId, patternId: best.patternId, tier: best.tier, text: best.text } : null;
    }

    root.HistoryFlowV2History = Object.freeze({ demoProject, syncError, attempt, decodeSlots, sameAttempt, persist, outbox,
        summarize, assess, recommendation });
})(globalThis);
