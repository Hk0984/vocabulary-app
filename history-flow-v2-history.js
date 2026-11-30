(function (root) {
    'use strict';

    const demoProject = 'demo-vocab-app-security';
    const syncError = '履歴を保存できませんでした。採点結果を表示したまま再試行できます。';
    const idOrder = (a, b) => a < b ? -1 : a > b ? 1 : 0;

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

    function outbox(storage) {
        const memory = new Map();
        const prefix = uid => 'history-flow-v2-demo-pending:' + uid + ':';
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
        const versions = new Map(entries.map(item => [item.id, item.revision]));
        const result = Object.fromEntries(['passages', 'units', 'blanks', 'knowledge', 'attributes', 'formats']
            .map(key => [key, new Map()]));
        const latest = new Map();
        const perfect = { correct: 0, total: 0 };
        let archived = 0;
        for (const item of [...attempts].sort((a, b) => b.at - a.at || idOrder(a.attemptId, b.attemptId))) {
            if (versions.get(item.passageId) !== item.revision) {
                archived += 1;
                continue;
            }
            if (!latest.has(item.passageId)) latest.set(item.passageId, item);
            perfect.correct += Number(item.perfect);
            perfect.total += 1;
            const passage = observe(result.passages, item.passageId, item.correctCount, item.totalSlots, item.at);
            passage.perfect = (passage.perfect ?? 0) + Number(item.perfect);
            passage.attempts = (passage.attempts ?? 0) + 1;
            observe(result.units, item.unitId, item.correctCount, item.totalSlots, item.at);
            const knowledge = new Map();
            for (const slot of item.slots) {
                const correct = Number(slot.correct);
                observe(result.blanks, item.passageId + '/' + slot.blankId, correct, 1, item.at);
                observe(result.attributes, slot.attribute, correct, 1, item.at);
                observe(result.formats, slot.format, correct, 1, item.at);
                for (const id of new Set(slot.knowledgeIds)) observe(knowledge, id, correct, 1, item.at);
            }
            for (const group of knowledge.values()) observe(result.knowledge, group.id, group.correct / group.total, 1, item.at);
        }
        return { ...result, latest, archived, perfect, untouched: entries.filter(item => !latest.has(item.id)) };
    }

    function recommendation(summary, candidates) {
        const recentFailures = [...summary.latest.values()].filter(item => !item.perfect)
            .sort((a, b) => {
                const priority = item => Math.min(1, ...item.slots.filter(slot => !slot.correct).flatMap(slot =>
                    slot.knowledgeIds.map(id => summary.knowledge.get(id)).filter(score => score?.total >= 3)
                        .map(score => (score.correct + 2) / (score.total + 4))));
                return priority(a) - priority(b) || b.at - a.at || idOrder(a.passageId, b.passageId);
            });
        const input = recentFailures[0];
        if (!input) return null;
        const misses = input.slots.filter(slot => !slot.correct);
        const ids = new Set(misses.flatMap(slot => slot.knowledgeIds));
        const transferToText = misses.some(slot => slot.format !== 'text');
        const choices = candidates.flatMap(entry => entry.patterns.map(pattern => {
            const matches = pattern.slots.filter(slot => slot.knowledgeIds.some(id => ids.has(id)));
            if (entry.id !== input.passageId && !matches.length) return null;
            const text = transferToText && (matches.length ? matches : pattern.slots).some(slot => slot.format === 'text');
            const tier = entry.id !== input.passageId ? 0 : pattern.id !== input.patternId ? 1 : 2;
            return { passageId: entry.id, patternId: pattern.id, tier, text };
        })).filter(Boolean);
        return choices.sort((a, b) => a.tier - b.tier || Number(b.text) - Number(a.text) ||
            idOrder(a.passageId, b.passageId) || idOrder(a.patternId, b.patternId))[0] || null;
    }

    root.HistoryFlowV2History = Object.freeze({ demoProject, syncError, attempt, decodeSlots, sameAttempt, persist, outbox, summarize, recommendation });
})(globalThis);
