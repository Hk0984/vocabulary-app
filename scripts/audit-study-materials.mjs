import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import '../attribute-tags.js';
import '../study-materials.js';

const core = globalThis.StudyMaterials;
const metrics = ['total', 'correct', 'wrong'];

export async function audit({ spreadsheetId, sheetId, rows, legacy = {}, fixed = {}, revisions }) {
    const materialId = core.materialId(spreadsheetId, sheetId);
    const validated = core.validate(rows, globalThis.AttributeTags.parse);
    const words = await core.identify(validated.words, { materialId }, revisions);
    const simulated = new Map();
    for (const word of words) {
        const id = core.documentId(word);
        if (!simulated.has(id)) simulated.set(id, []);
        simulated.get(id).push(word);
    }
    const sum = group => group.reduce((result, counts) => {
        for (const key of ['entries', ...metrics]) result[key] += counts[key];
        return result;
    }, { entries: 0, total: 0, correct: 0, wrong: 0 });
    const batches = [...simulated].map(([id, entries]) => core.migration(fixed[id] ?? {}, entries, Object.entries(legacy)).audit);
    const present = new Set(words.map(word => 'id_' + word.id));
    const missingKeys = Object.values(legacy).flatMap(doc => Object.keys(doc).filter(key => !present.has(key))).length;
    return { valid: words.length, issues: validated.issues, choiceConflicts: validated.conflicts, before: sum(batches.map(batch => batch.before)),
        after: sum(batches.map(batch => batch.after)), imported: sum(batches.map(batch => batch.imported)),
        missingKeys, unmatched: batches.reduce((total, batch) => total + batch.unmatched, 0),
        conflicts: batches.reduce((total, batch) => total + batch.conflicts, 0) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        if (!process.argv[2]) throw new Error('Missing audit file.');
        const input = JSON.parse(await readFile(process.argv[2], 'utf8'));
        console.log(JSON.stringify(await audit(input), null, 2));
    } catch {
        console.error('教材の照合入力を読み取れませんでした。');
        process.exitCode = 1;
    }
}
