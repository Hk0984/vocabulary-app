(function (root) {
    'use strict';

    const prefix = 'vocab.v1.';
    const columns = {
        id: ['id', '番号', '単語id', 'wordid', 'word_id'],
        front: ['表面', 'front', 'word', '単語', '英語'],
        back: ['裏面', 'back', 'meaning', '意味', '日本語']
    };
    const reserved = /^(?:history_(?:questions|flow)(?:_|$)|(?:管理|非公開|設定|内部)(?:用|$|[_\s-])|(?:admin|private|management)(?:$|[_\s-]))/i;
    const canonical = value => String(value ?? '').replace(/\r\n?/g, '\n').trim().normalize('NFC');
    const compareText = value => canonical(value).normalize('NFKC').replace(/\s+/g, ' ').toLowerCase();
    const legacyDocument = name => name.replace(/[\/\\?#\[\]\.\s]+/g, '_').slice(0, 120);
    const totals = ['total', 'correct', 'wrong'];
    const branchId = /^(0|[1-9][0-9]*)-([1-9][0-9]*)$/;
    const rangeId = id => typeof id === 'number' ? id : Number(branchId.exec(id)?.[1]);

    function materialId(spreadsheetId, sheetId) {
        if (!/^[A-Za-z0-9_-]+$/.test(spreadsheetId) || !Number.isSafeInteger(sheetId) || sheetId < 0) {
            throw new Error('Invalid spreadsheet identity.');
        }
        return prefix + spreadsheetId + '.' + sheetId;
    }

    function catalog(spreadsheetId, sheets) {
        return sheets.flatMap(({ properties: p }) => {
            if (!p || typeof p.title !== 'string' || !p.title || p.hidden || reserved.test(p.title) ||
                (p.sheetType && p.sheetType !== 'GRID') || !Number.isSafeInteger(p.sheetId) || p.sheetId < 0) return [];
            return [{ title: p.title, sheetId: p.sheetId, materialId: materialId(spreadsheetId, p.sheetId) }];
        });
    }

    function validate(values, parseTags) {
        const headers = (values[0] ?? []).map(value => canonical(value).toLowerCase());
        const index = Object.fromEntries(Object.entries(columns).map(([name, aliases]) =>
            [name, headers.findIndex(header => aliases.includes(header))]));
        const issues = [];
        for (const [name, aliases] of Object.entries(columns)) {
            if (headers.filter(header => aliases.includes(header)).length !== 1) issues.push({ row: 1, code: 'column', field: name });
        }
        if (issues.length) return { words: [], issues, conflicts: [] };
        const rows = [], ids = new Map(), pairs = new Map();
        const frontTags = headers.indexOf('front_tags'), backTags = headers.indexOf('back_tags');
        for (const [i, cells] of values.entries()) {
            if (!i || !cells?.some(value => canonical(value))) continue;
            const rawId = canonical(cells[index.id]);
            const branch = branchId.exec(rawId);
            const id = branch ? rawId : Number(rawId);
            const front = canonical(cells[index.front]), back = canonical(cells[index.back]);
            const front_tags = String(cells[frontTags] ?? ''), back_tags = String(cells[backTags] ?? '');
            const row = i + 1;
            const validId = branch
                ? Number.isSafeInteger(Number(branch[1])) && Number.isSafeInteger(Number(branch[2]))
                : /^[0-9]+$/.test(rawId) && Number.isSafeInteger(id);
            if (validId) ids.set(id, (ids.get(id) ?? 0) + 1);
            const pair = JSON.stringify([compareText(front), compareText(back)]);
            if (front && back) pairs.set(pair, (pairs.get(pair) ?? 0) + 1);
            const errors = [];
            if (!validId) errors.push('id');
            if (!front || !back) errors.push('empty');
            if (front.length > 3000 || back.length > 3000) errors.push('length');
            try { parseTags(front_tags); parseTags(back_tags); } catch { errors.push('tags'); }
            rows.push({ row, errors, pair, word: { id, front, back, front_tags, back_tags } });
        }
        const words = [], validRows = [];
        for (const { row, errors, pair, word } of rows) {
            if (ids.get(word.id) > 1) errors.push('duplicate-id');
            if (pairs.get(pair) > 1) errors.push('duplicate-card');
            if (errors.length) issues.push(...errors.map(code => ({ row, code })));
            else { words.push(word); validRows.push({ row, word }); }
        }
        const conflicts = [];
        for (const side of ['front', 'back']) {
            const prompts = new Map();
            for (const entry of validRows) {
                const key = compareText(entry.word[side]);
                if (!prompts.has(key)) prompts.set(key, []);
                prompts.get(key).push(entry.row);
            }
            for (const group of prompts.values()) if (group.length > 1) conflicts.push({ side, rows: group });
        }
        return { words, issues, conflicts };
    }

    async function version(front, back) {
        const input = new TextEncoder().encode(JSON.stringify([canonical(front), canonical(back)]));
        const hash = await crypto.subtle.digest('SHA-256', input);
        return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
    }

    async function identify(words, material, revisions = {}) {
        return Promise.all(words.map(async word => {
            const contentVersion = await version(word.front, word.back);
            const approved = revisions[word.id]?.[contentVersion];
            const identityVersion = /^[a-f0-9]{64}$/.test(approved ?? '') ? approved : contentVersion;
            return { ...word, materialId: material.materialId, materialTitle: material.title, contentVersion, identityVersion };
        }));
    }

    const documentId = word => word.materialId + '.p' + Math.floor(rangeId(word.id) / 16);
    const questionKey = word => 'id_' + word.id + '_' + word.identityVersion;

    function reviewedSources(links) {
        const claimed = new Set();
        const exactTitles = new Map(), byMaterial = new Map();
        for (const [id, names] of Object.entries(links)) {
            if (!/^vocab\.v1\.[A-Za-z0-9_-]+\.\d+$/.test(id) || !Array.isArray(names)) throw new Error('Invalid legacy mapping.');
            const sources = names.map(title => {
                if (typeof title !== 'string' || !title.trim() || reserved.test(title) || reserved.test(legacyDocument(title))) {
                    throw new Error('Invalid legacy title.');
                }
                const doc = legacyDocument(title);
                if (claimed.has(doc)) throw new Error('Ambiguous legacy document.');
                claimed.add(doc);
                exactTitles.set(title, id);
                return doc;
            });
            byMaterial.set(id, sources);
        }
        return { exactTitles, byMaterial };
    }

    function counters(row = {}) {
        const result = Object.fromEntries(totals.map(key => [key, Number(row[key] ?? 0)]));
        if (totals.some(key => !Number.isSafeInteger(result[key]) || result[key] < 0) ||
            result.total !== result.correct + result.wrong) throw new Error('Inconsistent progress totals.');
        return result;
    }

    function migration(shard, words, sources) {
        const writes = {};
        const audit = { before: { entries: 0, ...counters() }, after: { entries: 0, ...counters() },
            imported: { entries: 0, ...counters() }, unmatched: 0, conflicts: 0 };
        const add = (target, counts) => {
            for (const field of totals) {
                const sum = target[field] + counts[field];
                if (!Number.isSafeInteger(sum)) throw new Error('Progress total is out of range.');
                target[field] = sum;
            }
        };
        for (const word of words) {
            const key = questionKey(word), current = shard[key];
            const before = counters(current), after = { ...before };
            const legacy = { ...current?.legacy };
            let latest = current?.lastAnswered;
            let changed = false;
            if (current) { audit.before.entries++; add(audit.before, before); }
            for (const [source, rows] of sources) {
                const line = rows['id_' + word.id];
                if (!line) continue;
                if (canonical(line.front) !== word.front || canonical(line.back) !== word.back) {
                    audit.unmatched++;
                    continue;
                }
                let count;
                try { count = counters(line); } catch { audit.conflicts++; continue; }
                // Source IDs may contain dots or leading underscores. Encode them as safe map keys.
                const oldKey = encodeURIComponent(source), sourceKey = 'doc:' + oldKey;
                const prior = Object.hasOwn(legacy, sourceKey) ? legacy[sourceKey]
                    : Object.hasOwn(legacy, oldKey) ? legacy[oldKey] : null;
                if (prior) {
                    if (totals.some(field => count[field] !== prior[field])) audit.conflicts++;
                    continue;
                }
                if (!count.total) continue;
                add(after, count);
                add(audit.imported, count);
                audit.imported.entries++;
                legacy[sourceKey] = count;
                const time = value => value?.toMillis?.() ?? (Number(value) || 0);
                if (line.lastAnswered != null && (!latest || time(line.lastAnswered) > time(latest))) latest = line.lastAnswered;
                changed = true;
            }
            if (current || changed) { audit.after.entries++; add(audit.after, after); }
            if (changed) writes[key] = { ...current, ...after, id: word.id, front: word.front, back: word.back,
                contentVersion: word.contentVersion, legacy, ...(latest == null ? {} : { lastAnswered: latest }) };
        }
        if (totals.some(field => audit.after[field] !== audit.before[field] + audit.imported[field])) {
            throw new Error('Migration count mismatch.');
        }
        return { writes, audit };
    }

    root.StudyMaterials = { prefix, materialId, catalog, validate, version, identify, documentId, questionKey, rangeId, reviewedSources, migration };
})(typeof window === 'undefined' ? globalThis : window);
