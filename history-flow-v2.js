/* History Flow 2.0 data validation and session engine. No I/O or persistence. */
(function (root) {
    'use strict';

    const AXES = ['chronological', 'comparative', 'thematic'];
    const DIFFICULTIES = ['basic', 'standard', 'advanced'];
    const LENGTHS = ['short', 'standard', 'long'];
    const FORMATS = ['choice', 'bank', 'text'];
    const RELATION_TYPES = [
        'chronology', 'cause', 'background', 'purpose', 'result', 'person_policy',
        'membership', 'contemporary', 'comparison', 'continuity', 'geography'
    ];
    const PLACEHOLDER = /\{\{([A-Za-z][A-Za-z0-9_-]{0,79})\}\}/g;
    const MAX_ANSWER = 500;
    const LIMITS = Object.freeze({ candidates: 20, patterns: 12, slots: 12, bank: 24, passageBytes: 120 * 1024 });

    function fail(message) {
        throw new Error(message);
    }

    function record(value) {
        return value !== null && typeof value === 'object' && !Array.isArray(value);
    }

    function fields(value, required, optional = []) {
        const allowed = new Set([...required, ...optional]);
        if (!record(value) || required.some(key => !Object.hasOwn(value, key)) ||
            Object.keys(value).some(key => !allowed.has(key))) {
            fail('必須項目がないか、未定義の項目が含まれています。');
        }
    }

    function text(value, max) {
        return typeof value === 'string' && value.length <= max && value.trim().length > 0;
    }

    function id(value) {
        return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(value);
    }

    function catalogId(value) {
        return typeof value === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(value);
    }

    function boundedList(value, min, max, valid, message) {
        if (!Array.isArray(value) || value.length < min || value.length > max ||
            !Array.from(value).every(valid)) fail(message);
    }

    function unique(values, message) {
        if (new Set(values).size !== values.length) fail(message);
    }

    function normalizeAnswer(value) {
        return value.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
    }

    function validateReferences(value) {
        for (const [key, valid] of [
            ['knowledge_ids', id],
            ['history_question_ids', item => typeof item === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(item)]
        ]) {
            if (!Object.hasOwn(value, key)) continue;
            boundedList(value[key], 0, 64, valid, '関連IDが不正です。');
            unique(value[key], '関連IDが重複しています。');
        }
    }

    function validateBlank(blank) {
        fields(blank, ['id', 'answer', 'aliases', 'distractors', 'explanation', 'formats', 'attribute', 'difficulty'],
            ['knowledge_ids', 'history_question_ids']);
        if (!id(blank.id) || !text(blank.answer, MAX_ANSWER) || !text(blank.explanation, 4000) ||
            !DIFFICULTIES.includes(blank.difficulty)) fail('空欄ID、正答、解説、難易度のいずれかが不正です。');
        if (typeof blank.attribute !== 'string' || root.AttributeTags.parse(blank.attribute).length !== 1) {
            fail('空欄の属性ラベルを1件指定してください。');
        }
        boundedList(blank.formats, 1, FORMATS.length, format => FORMATS.includes(format), '空欄の対応形式が不正です。');
        unique(blank.formats, '空欄の対応形式が重複しています。');
        boundedList(blank.aliases, 0, 8, alias => text(alias, MAX_ANSWER), '空欄の別表記が不正です。');
        boundedList(blank.distractors, blank.formats.includes('choice') ? 1 : 0, 7, entry => {
            fields(entry, ['text'], ['explanation']);
            return text(entry.text, MAX_ANSWER) && (!Object.hasOwn(entry, 'explanation') || text(entry.explanation, 4000));
        }, '空欄の誤答候補が不正です。');
        unique([blank.answer, ...blank.aliases, ...blank.distractors.map(option => option.text)].map(normalizeAnswer),
            '正答・別表記・誤答候補が正規化後に重複しています。');
        validateReferences(blank);
    }

    function validatePattern(pattern, blanks) {
        fields(pattern, ['id', 'slots', 'difficulty', 'reviewed'], ['bank', 'allow_reuse']);
        if (!id(pattern.id) || !DIFFICULTIES.includes(pattern.difficulty) || pattern.reviewed !== true) {
            fail('パターンID、難易度、確認状態のいずれかが不正です。');
        }
        boundedList(pattern.slots, 2, LIMITS.slots, slot => {
            fields(slot, ['blank_id', 'format']);
            return blanks.get(slot.blank_id)?.formats.includes(slot.format);
        }, 'パターンの空欄参照または解答形式が不正です。');
        unique(pattern.slots.map(slot => slot.blank_id), 'パターン内で空欄が重複しています。');

        const shared = pattern.slots.filter(slot => slot.format === 'bank');
        if (!shared.length) {
            if (Object.hasOwn(pattern, 'bank') || Object.hasOwn(pattern, 'allow_reuse')) fail('語群を使う空欄がありません。');
            return;
        }
        if (typeof pattern.allow_reuse !== 'boolean') fail('語群の再使用可否を指定してください。');
        boundedList(pattern.bank, 2, LIMITS.bank, word => text(word, MAX_ANSWER), '共通語群が不正です。');
        const words = pattern.bank.map(normalizeAnswer);
        unique(words, '共通語群の語句が正規化後に重複しています。');
        const correctWords = shared.map(({ blank_id }) => {
            const blank = blanks.get(blank_id);
            const answer = normalizeAnswer(blank.answer);
            if (!words.includes(answer) || blank.aliases.some(alias => words.includes(normalizeAnswer(alias)))) {
                fail('共通語群では空欄ごとに正答1件を含めてください。');
            }
            return answer;
        });
        if (!pattern.allow_reuse) unique(correctWords, '再使用不可の共通語群で正答が重複しています。');
    }

    function validateStructure(passage) {
        if (Object.hasOwn(passage, 'relationships')) {
            const knowledge = new Set([...(passage.knowledge_ids ?? []), ...passage.blanks.flatMap(blank => blank.knowledge_ids ?? [])]);
            boundedList(passage.relationships, 0, 40, relation => {
                fields(relation, ['type', 'from', 'to'], ['label']);
                return RELATION_TYPES.includes(relation.type) && relation.from !== relation.to &&
                    knowledge.has(relation.from) && knowledge.has(relation.to) &&
                    (!Object.hasOwn(relation, 'label') || text(relation.label, 500));
            }, '関係の種類、知識IDの参照、説明のいずれかが不正です。');
            unique(passage.relationships.map(item => JSON.stringify([item.type, item.from, item.to])), '同じ関係が重複しています。');
        }
        if (Object.hasOwn(passage, 'timeline')) {
            boundedList(passage.timeline, 0, 30, (item, index, entries) => {
                fields(item, ['year', 'label']);
                return Number.isInteger(item.year) && item.year !== 0 && Math.abs(item.year) <= 100000 &&
                    text(item.label, 500) && (!index || entries[index - 1].year <= item.year);
            }, '年表の年（0年不可）、並び順、説明のいずれかが不正です。');
            unique(passage.timeline.map(item => JSON.stringify([item.year, item.label])), '年表の項目が重複しています。');
        }
    }

    function validatePassage(passage, { regions = root.HistoryClassification.master, units } = {}) {
        fields(passage, [
            'schema_version', 'id', 'revision', 'title', 'body', 'unit_id', 'area_codes', 'period_codes',
            'century_codes', 'time_ranges', 'themes', 'axis', 'difficulty', 'length', 'explanation', 'blanks', 'patterns'
        ], ['knowledge_ids', 'relationships', 'timeline', 'history_question_ids']);
        if (passage.schema_version !== '2.0' || !catalogId(passage.id) || !Number.isSafeInteger(passage.revision) || passage.revision < 1 ||
            !text(passage.title, 160) || !text(passage.body, 10000) || !text(passage.explanation, 8000) ||
            !catalogId(passage.unit_id) || (units && !units.has(passage.unit_id)) || !AXES.includes(passage.axis) ||
            !DIFFICULTIES.includes(passage.difficulty) || !LENGTHS.includes(passage.length)) fail('原文の基本項目が不正です。');
        boundedList(passage.themes, 1, 12, tag => typeof tag === 'string' && /^[a-z][a-z0-9_]{0,39}$/.test(tag), 'テーマコードが不正です。');
        unique(passage.themes, 'テーマコードが重複しています。');
        if (!regions) fail('地域マスターが必要です。');
        if (typeof passage.area_codes !== 'string' || passage.area_codes.split(';').length > 12) fail('地域コードが多すぎるか不正です。');
        root.HistoryClassification.validate(passage, regions);
        validateReferences(passage);

        boundedList(passage.blanks, 2, LIMITS.candidates, blank => {
            validateBlank(blank);
            return true;
        }, '原文の空欄候補数が不正です。');
        unique(passage.blanks.map(blank => blank.id), '原文内で空欄IDが重複しています。');
        const blanks = new Map(passage.blanks.map(blank => [blank.id, blank]));
        const references = [...passage.body.matchAll(PLACEHOLDER)].map(match => match[1]);
        if (references.length !== blanks.size || new Set(references).size !== references.length ||
            references.some(key => !blanks.has(key)) || /[{}]/.test(passage.body.replace(PLACEHOLDER, ''))) {
            fail('本文で空欄候補をそれぞれ1回ずつ参照してください。');
        }

        boundedList(passage.patterns, 1, LIMITS.patterns, pattern => {
            validatePattern(pattern, blanks);
            return true;
        }, '原文のパターン数が不正です。');
        unique(passage.patterns.map(pattern => pattern.id), '原文内でパターンIDが重複しています。');
        validateStructure(passage);
        if (new TextEncoder().encode(JSON.stringify(passage)).length > LIMITS.passageBytes) fail('原文データの容量が上限を超えています。');
        return passage;
    }

    function completed(passage) {
        const answers = new Map(passage.blanks.map(blank => [blank.id, blank.answer]));
        return passage.body.replace(PLACEHOLDER, (_, key) => answers.get(key));
    }

    function seededRandom(seed) {
        // FNV-1a over UTF-16 for a stable seed, followed by Mulberry32 for shuffling.
        let state = 2166136261;
        const key = String(seed);
        for (let index = 0; index < key.length; index += 1) {
            state = Math.imul(state ^ key.charCodeAt(index), 16777619);
        }
        return () => {
            state = (state + 0x6D2B79F5) | 0;
            let mixed = Math.imul(state ^ (state >>> 15), state | 1);
            mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
            return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
        };
    }

    function selectPattern(passage, { previousId, format, difficulty, rng = Math.random, preferredBlankIds = [] } = {}) {
        let candidates = passage.patterns.filter(pattern => {
            if (pattern.reviewed !== true || (difficulty && pattern.difficulty !== difficulty)) return false;
            if (!format || format === 'all') return true;
            const formats = new Set(pattern.slots.map(slot => slot.format));
            return format === 'mixed' ? formats.size > 1 : formats.size === 1 && formats.has(format);
        });
        if (!candidates.length) return null;
        const preferred = new Set(preferredBlankIds);
        if (preferred.size) {
            const scores = candidates.map(pattern => pattern.slots.filter(slot => preferred.has(slot.blank_id)).length);
            const highest = Math.max(...scores);
            candidates = candidates.filter((_, index) => scores[index] === highest);
        }
        const alternatives = candidates.filter(pattern => pattern.id !== previousId);
        const pool = alternatives.length ? alternatives : candidates;
        return pool[Math.floor(rng() * pool.length)];
    }

    function compile(passage, patternId, rng = Math.random) {
        const pattern = passage.patterns.find(item => item.id === patternId && item.reviewed === true);
        if (!pattern) fail('確認済みのパターンが見つかりません。');
        const candidates = new Map(passage.blanks.map(blank => [blank.id, blank]));
        const slots = new Map(pattern.slots.map(slot => [slot.blank_id, slot.format]));
        const bank = root.HistoryFlow.shuffle(pattern.bank ?? [], rng);
        const segments = [];
        const blanks = [];
        let cursor = 0;
        let prose = '';
        for (const match of passage.body.matchAll(PLACEHOLDER)) {
            const [marker, key] = match;
            const index = match.index;
            prose += passage.body.slice(cursor, index);
            cursor = index + marker.length;
            const candidate = candidates.get(key);
            const format = slots.get(key);
            if (!format) {
                prose += candidate.answer;
                continue;
            }
            if (prose) segments.push(prose);
            prose = '';
            const blank = { id: key, format, ordinal: blanks.length + 1, answer: candidate.answer };
            if (format === 'choice') blank.choices = root.HistoryFlow.shuffle([candidate.answer, ...candidate.distractors.map(item => item.text)], rng);
            segments.push(blank);
            blanks.push(blank);
        }
        prose += passage.body.slice(cursor);
        if (prose) segments.push(prose);
        return { passage, pattern, segments, blanks, bank, completed: completed(passage) };
    }

    function grade(exercise, answers) {
        if (!record(answers) || Object.keys(answers).length !== exercise.blanks.length) return null;
        const givenBankWords = new Set();
        const candidates = new Map(exercise.passage.blanks.map(blank => [blank.id, blank]));
        const results = [];
        for (const blank of exercise.blanks) {
            if (!Object.hasOwn(answers, blank.id)) return null;
            const given = answers[blank.id];
            if (!text(given, MAX_ANSWER)) return null;
            const normalized = normalizeAnswer(given);
            if (blank.format === 'choice' && !blank.choices.includes(given)) return null;
            if (blank.format === 'bank') {
                if (!exercise.bank.includes(given) || (!exercise.pattern.allow_reuse && givenBankWords.has(given))) return null;
                givenBankWords.add(given);
            }
            const candidate = candidates.get(blank.id);
            const accepted = blank.format === 'text' ? [candidate.answer, ...candidate.aliases] : [candidate.answer];
            const correct = accepted.some(answer => normalizeAnswer(answer) === normalized);
            const distractor = candidate.distractors.find(option => normalizeAnswer(option.text) === normalized);
            results.push({
                id: blank.id, answer: candidate.answer, given, correct, explanation: candidate.explanation,
                distractorExplanation: distractor?.explanation, attribute: candidate.attribute,
                knowledge_ids: candidate.knowledge_ids ?? [], history_question_ids: candidate.history_question_ids ?? []
            });
        }
        const correct = results.filter(result => result.correct).length;
        return { correct, total: results.length, perfect: correct === results.length, results };
    }

    root.HistoryFlowV2 = {
        validatePassage, compile, grade, completed, selectPattern, normalize: normalizeAnswer, seededRandom, LIMITS
    };
})(typeof window !== 'undefined' ? window : globalThis);
