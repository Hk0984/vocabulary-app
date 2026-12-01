/* Static, public-only catalog. Passage bodies are requested individually. */
(function (root) {
    'use strict';

    const catalogFile = 'history-flow-v2-catalog.json';
    const reviewIndexFile = 'history-flow-v2-review-index.json';
    const maxReviewIndexBytes = 16 * 1024 * 1024;
    const maxCatalogBytes = 512 * 1024;
    const maxPassageBytes = 120 * 1024;
    const idFormat = /^[a-z][a-z0-9_-]{0,63}$/;
    const patternIdFormat = /^[A-Za-z][A-Za-z0-9_-]{0,79}$/;
    const difficulties = ['basic', 'standard', 'advanced'];
    const axes = ['chronological', 'comparative', 'thematic'];
    const formats = ['mixed', 'choice', 'bank', 'text'];
    const classificationKeys = ['area_codes', 'period_codes', 'century_codes', 'time_ranges'];
    const entryKeys = ['id', 'revision', 'unit_id', 'title', ...classificationKeys, 'themes', 'axis', 'difficulty', 'length', 'patterns'];
    const patternKeys = ['id', 'difficulty', 'format', 'blank_count'];
    const causalAttributes = new Set(['cause', 'background', 'purpose', 'means', 'result', 'influence', 'effect', 'impact']);
    const contentFlags = Object.freeze({ term: 1, causal: 2, sentenceChoice: 4 });

    function isCausalAttribute(attribute) {
        const [category, detail] = attribute.split('/');
        return category === 'relation' && causalAttributes.has(detail);
    }

    function hasKeys(value, keys) {
        return value && typeof value === 'object' && !Array.isArray(value) &&
            Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
    }

    function title(value) {
        return typeof value === 'string' && value.trim() && value.length <= 160;
    }

    function pathFor(id) {
        if (typeof id !== 'string' || !idFormat.test(id)) throw new Error('長文教材のIDが不正です。');
        return 'history-flow-v2-content/' + id + '.json';
    }

    function validateCatalog(raw, regions) {
        if (!hasKeys(raw, ['schema_version', 'units', 'entries']) || raw.schema_version !== '2.0' ||
            !Array.isArray(raw.units) || !raw.units.length || raw.units.length > 100 ||
            !Array.isArray(raw.entries) || raw.entries.length > 500) {
            throw new Error('長文教材の一覧形式が不正です。');
        }
        const unitIds = new Set();
        const orders = new Set();
        for (const unit of raw.units) {
            if (!hasKeys(unit, ['id', 'title', 'order']) || typeof unit.id !== 'string' || !idFormat.test(unit.id) ||
                unitIds.has(unit.id) || !title(unit.title) || !Number.isSafeInteger(unit.order) ||
                unit.order < 1 || orders.has(unit.order)) throw new Error('長文教材の単元が不正です。');
            unitIds.add(unit.id);
            orders.add(unit.order);
        }

        const passageIds = new Set();
        for (const entry of raw.entries) {
            if (!hasKeys(entry, entryKeys) || typeof entry.id !== 'string' || !idFormat.test(entry.id) ||
                passageIds.has(entry.id) || !Number.isSafeInteger(entry.revision) || entry.revision < 1 ||
                !unitIds.has(entry.unit_id) || !title(entry.title) || !axes.includes(entry.axis) ||
                !difficulties.includes(entry.difficulty) || !['short', 'standard', 'long'].includes(entry.length) ||
                !Array.isArray(entry.themes) || !entry.themes.length || entry.themes.length > 12 ||
                entry.themes.some(theme => typeof theme !== 'string' || !/^[a-z][a-z0-9_]{0,39}$/.test(theme)) ||
                new Set(entry.themes).size !== entry.themes.length ||
                !Array.isArray(entry.patterns) || !entry.patterns.length || entry.patterns.length > 12) {
                throw new Error('長文教材の一覧項目が不正です。');
            }
            if (typeof entry.area_codes !== 'string' || entry.area_codes.split(';').length > 12) {
                throw new Error('長文教材の地域コードが不正です。');
            }
            root.HistoryClassification.validate(entry, regions);
            const patternIds = new Set();
            for (const pattern of entry.patterns) {
                if (!(hasKeys(pattern, patternKeys) || hasKeys(pattern, [...patternKeys, 'content'])) ||
                    typeof pattern.id !== 'string' || !patternIdFormat.test(pattern.id) || patternIds.has(pattern.id) ||
                    !difficulties.includes(pattern.difficulty) || !formats.includes(pattern.format) ||
                    !Number.isInteger(pattern.blank_count) || pattern.blank_count < 2 || pattern.blank_count > 12 ||
                    (Object.hasOwn(pattern, 'content') && ![0, 1, 2, 3, 6, 7].includes(pattern.content))) {
                    throw new Error('長文教材の出題パターン一覧が不正です。');
                }
                patternIds.add(pattern.id);
            }
            passageIds.add(entry.id);
        }
        return raw;
    }

    function describePassage(passage) {
        const entry = Object.fromEntries(entryKeys.filter(key => key !== 'patterns').map(key => [key, passage[key]]));
        const attributes = new Map(passage.blanks.map(blank => [blank.id, blank.attribute]));
        entry.patterns = passage.patterns.map(pattern => {
            const types = new Set(pattern.slots.map(slot => slot.format));
            let content = 0;
            for (const slot of pattern.slots) {
                const attribute = attributes.get(slot.blank_id);
                if (isCausalAttribute(attribute)) {
                    content |= contentFlags.causal;
                    if (slot.format === 'choice') content |= contentFlags.sentenceChoice;
                } else if (!attribute.startsWith('relation/')) content |= contentFlags.term;
            }
            return {
                id: pattern.id,
                difficulty: pattern.difficulty,
                format: types.size === 1 ? pattern.slots[0].format : 'mixed',
                blank_count: pattern.slots.length,
                content
            };
        });
        return entry;
    }

    function validateListedPassage(raw, entry, { regions, units }) {
        const passage = root.HistoryFlowV2.validatePassage(raw, { regions, units });
        const actual = describePassage(passage);
        const samePatterns = actual.patterns.length === entry.patterns.length && actual.patterns.every((pattern, i) => {
            const listed = entry.patterns[i];
            return patternKeys.every(key => pattern[key] === listed[key]) &&
                (!Object.hasOwn(listed, 'content') || pattern.content === listed.content);
        });
        const sameThemes = actual.themes.length === entry.themes.length && actual.themes.every((theme, i) => theme === entry.themes[i]);
        if (!samePatterns || !sameThemes || entryKeys.filter(key => !['patterns', 'themes'].includes(key))
            .some(key => actual[key] !== entry[key])) throw new Error('長文教材の一覧と本文が一致しません。');
        return passage;
    }

    async function getJson(path, maxBytes) {
        const response = await root.fetch('./' + path);
        if (!response.ok) throw new Error('長文教材を取得できませんでした。');
        const bytes = await response.arrayBuffer();
        if (bytes.byteLength > maxBytes) throw new Error('長文教材のデータが上限を超えました。');
        return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    }

    function describeReview(passage) {
        const blanks = new Map(passage.blanks.map(blank => [blank.id, blank]));
        return { id: passage.id, revision: passage.revision, patterns: passage.patterns.map(pattern => ({
            id: pattern.id, slots: pattern.slots.map(({ blank_id, format }) => {
                const { knowledge_ids, attribute } = blanks.get(blank_id);
                return { format, knowledgeIds: knowledge_ids || [], attribute };
            })
        })) };
    }

    let reviewIndex;
    async function loadReviewIndex() {
        reviewIndex ??= getJson(reviewIndexFile, maxReviewIndexBytes).catch(error => {
            reviewIndex = undefined;
            throw error;
        });
        return reviewIndex;
    }

    let catalogPromise;
    function load() {
        catalogPromise ??= Promise.all([
            getJson(catalogFile, maxCatalogBytes),
            getJson('history-regions.json', 512 * 1024)
        ]).then(([raw, master]) => {
            const regions = root.HistoryClassification.validateMaster(master);
            const { units, entries } = validateCatalog(raw, regions);
            return { units: [...units].sort((a, b) => a.order - b.order), entries, regions };
        }).catch(error => {
            catalogPromise = undefined;
            throw error;
        });
        return catalogPromise;
    }

    const loaded = new Map();
    const pending = new Map();
    async function loadPassage(entry) {
        const { units, entries, regions } = await load();
        const listed = entries.find(item => item.id === entry.id && item.revision === entry.revision);
        if (!listed) throw new Error('長文教材が一覧にありません。');
        const id = listed.id;
        if (loaded.has(id)) {
            const passage = loaded.get(id);
            loaded.delete(id);
            loaded.set(id, passage);
            return passage;
        }
        if (!pending.has(id)) {
            const request = getJson(pathFor(id), maxPassageBytes)
                .then(raw => {
                    const passage = validateListedPassage(raw, listed, { regions, units: new Set(units.map(unit => unit.id)) });
                    loaded.set(id, passage);
                    if (loaded.size > 3) loaded.delete(loaded.keys().next().value);
                    return passage;
                })
                .finally(() => pending.delete(id));
            pending.set(id, request);
        }
        return pending.get(id);
    }

    root.HistoryFlowV2Catalog = Object.freeze({
        load, loadPassage, validateCatalog, describePassage, validateListedPassage, pathFor,
        catalogFile, maxCatalogBytes, maxPassageBytes, contentFlags, isCausalAttribute,
        describeReview, loadReviewIndex, reviewIndexFile, maxReviewIndexBytes
    });
})(globalThis);
