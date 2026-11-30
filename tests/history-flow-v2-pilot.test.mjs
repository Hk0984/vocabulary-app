import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import '../attribute-tags.js';
import '../history-classification.js';
import '../history-flow.js';
import '../history-flow-v2.js';
import '../history-flow-v2-catalog.js';
import { loadHistoryQuizCsv } from '../scripts/history-quiz-details.mjs';

const read = filename => readFile(new URL('../' + filename, import.meta.url), 'utf8');
const regions = JSON.parse(await read('history-regions.json'));
const manifest = JSON.parse(await read(HistoryFlowV2Catalog.catalogFile));
const master = HistoryClassification.validateMaster(regions);
const units = new Set(manifest.units.map(unit => unit.id));
HistoryFlowV2Catalog.validateCatalog(manifest, master);

test('pilot catalog compiles and grades every checked pattern, with feedback and without directly exposing answers', async () => {
    assert.ok(manifest.entries.length >= 15);
    for (const entry of manifest.entries) {
        const raw = JSON.parse(await read(HistoryFlowV2Catalog.pathFor(entry.id)));
        const { id, patterns, blanks } = HistoryFlowV2Catalog.validateListedPassage(raw, entry, { regions: master, units });
        for (const pattern of patterns) {
            const label = id + '/' + pattern.id;
            const make = () => HistoryFlowV2.compile(raw, pattern.id, HistoryFlowV2.seededRandom(label));
            const exercise = make();
            assert.deepEqual(exercise, make());
            const visible = HistoryFlowV2.normalize(raw.title + ' ' + exercise.segments
                .map(segment => typeof segment === 'string' ? segment : '\uFFFF').join(''));
            for (const blank of exercise.blanks) {
                assert.ok(!visible.includes(HistoryFlowV2.normalize(blank.answer)), label + '/' + blank.id);
            }
            const answers = Object.fromEntries(exercise.blanks.map(blank => [blank.id, blank.answer]));
            const correct = HistoryFlowV2.grade(exercise, answers);
            assert.equal(correct.perfect, true, label);
            assert.equal(correct.total, pattern.slots.length, label);
            assert.equal(exercise.completed.includes('{{'), false);
            assert.ok(correct.results.every(result => result.explanation.length > 0));
            for (const slot of exercise.blanks.filter(slot => slot.format === 'text')) {
                for (const alias of blanks.find(blank => blank.id === slot.id).aliases) {
                    assert.equal(HistoryFlowV2.grade(exercise, { ...answers, [slot.id]: alias }).perfect, true, label);
                }
                const partial = HistoryFlowV2.grade(exercise, { ...answers, [slot.id]: '別の架空の答え' });
                assert.equal(partial.correct, correct.total - 1, label);
                assert.equal(partial.perfect, false);
            }
        }
    }
});

test('every public question link resolves against the local reviewed one-to-one export', async () => {
    const { values } = await loadHistoryQuizCsv(await read('config/history-quiz-reviewed.csv'), regions);
    const questionIds = new Set(values.slice(1).map(row => row[0]));
    for (const entry of manifest.entries) {
        const passage = JSON.parse(await read(HistoryFlowV2Catalog.pathFor(entry.id)));
        const links = [passage, ...passage.blanks].flatMap(part => part.history_question_ids ?? []);
        for (const id of links) {
            assert.ok(questionIds.has(id), entry.id + '/' + id);
            assert.notEqual(id, 'hv1_rebuild1_cn_history_0410');
        }
    }
});
