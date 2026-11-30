import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
    buildCatalog, exportPublicQuestions, passagesFromCsv, passagesToCsv, summarizeCoverage, validatePassages,
} from '../scripts/history-flow-v2-authoring.mjs';

const { BASE_HEADERS, HEADERS, validateMaster } = HistoryClassification;
const regions = validateMaster(JSON.parse(readFileSync(new URL('../history-regions.json', import.meta.url), 'utf8')));
const context = { regions, catalog: { units: [
    { id: 'unit-a', title: '単元A', order: 1 }, { id: 'unit-b', title: '単元B', order: 2 }
] } };
const row = ['quiz_a', 'source-1', 'どの語句か。', '答え', '候補 A', '候補 B', '候補 C', '1', '補足。'];

function samplePassage() {
    return {
        schema_version: '2.0', id: 'example', revision: 1, title: '用語と結果',
        body: '架空の出来事を「{{term}}」と呼ぶ。\n\nその結果は{{effect}}。',
        unit_id: 'unit-a', area_codes: 'geo.china', period_codes: 'medieval',
        century_codes: 'ce_10', time_ranges: '901..901', themes: ['politics'],
        axis: 'chronological', difficulty: 'basic', length: 'short',
        explanation: '例示中の用語と結果。', history_question_ids: ['quiz_b', 'unknown'],
        knowledge_ids: ['knowledge_effect', 'knowledge_term'],
        relationships: [{ type: 'result', from: 'knowledge_term', to: 'knowledge_effect' }],
        blanks: [
            {
                id: 'term', answer: '集会', aliases: [], distractors: [], explanation: '名称を答える。',
                formats: ['text'], attribute: 'concept/term', difficulty: 'basic',
                history_question_ids: ['quiz_a'], knowledge_ids: ['knowledge_term'],
            },
            {
                id: 'effect', answer: '各地区が参加した', aliases: [], distractors: [], explanation: '架空の集会の結果。',
                formats: ['text'], attribute: 'relation/result', difficulty: 'basic', knowledge_ids: ['knowledge_effect'],
            },
        ],
        patterns: [{ id: 'enter', slots: [{ blank_id: 'term', format: 'text' }, { blank_id: 'effect', format: 'text' }], difficulty: 'basic', reviewed: true }],
    };
}

test('builds a metadata-only catalog from confirmed passages', () => {
    const passage = samplePassage();
    const catalog = JSON.parse(buildCatalog([passage], context));
    assert.deepEqual(catalog.units, context.catalog.units);
    assert.equal(catalog.entries[0].id, passage.id);
    assert.deepEqual(catalog.entries[0].patterns, [{ id: 'enter', difficulty: 'basic', format: 'text', blank_count: 2 }]);
    assert.equal(catalog.entries[0].body, undefined);
    passage.patterns[0].reviewed = false;
    assert.throws(() => buildCatalog([passage], context), /確認状態/);
});

test('exports exact public CSV with BOM, quotes and embedded line breaks', () => {
    const source = '\uFEFF' + BASE_HEADERS.join(',') + '\r\n' +
        'quiz_a,source-1,"A, ""B""\nC",答え,候補 A,候補 B,候補 C,2,"補足, 次の行\n続き"\r\n';
    const result = exportPublicQuestions(source, regions);
    assert.equal(result.input_columns, 9);
    assert.deepEqual(result.questions[0], {
        id: 'quiz_a', source_id: 'source-1', question: 'A, "B"\nC', correct_answer: '候補 A',
        distractors: ['答え', '候補 B', '候補 C'], explanation: '補足, 次の行\n続き',
        classification: { periods: ['unclassified'], centuries: [], areas: ['unclassified'], ranges: [], warnings: [] },
    });
});

test('exports public Sheets values JSON with parsed classification and preserves existing IDs', () => {
    const values = [HEADERS, [...row.slice(0, 7), 1, row[8], 'medieval', 'ce_10', 'geo.china', '901..901']];
    const result = exportPublicQuestions({ range: 'history_questions!A1:M2', majorDimension: 'ROWS', values }, regions);
    assert.equal(result.input_columns, 13);
    assert.equal(result.questions[0].id, row[0]);
    assert.deepEqual(result.questions[0].classification, {
        periods: ['medieval'], centuries: ['ce_10'], areas: ['geo.china'], ranges: [[901, 901]], warnings: [],
    });
});

test('rejects extra columns, management wrappers, duplicate IDs and ambiguous normalized choices', () => {
    assert.throws(() => exportPublicQuestions([[...HEADERS, 'status'], row], regions), /公開9列または13列/);
    assert.throws(() => exportPublicQuestions({ values: [BASE_HEADERS, row], audit: [] }, regions), /列見出しと行の配列/);
    assert.throws(() => exportPublicQuestions({ values: [BASE_HEADERS, row], majorDimension: 'COLUMNS' }, regions), /列見出しと行の配列/);
    assert.throws(() => exportPublicQuestions([BASE_HEADERS, row, [...row, 'draft']], regions), /データ行2の列/);
    assert.throws(() => exportPublicQuestions([BASE_HEADERS, row, row], regions), /重複ID/);
    assert.throws(() => exportPublicQuestions([BASE_HEADERS, row.map((value, index) => index === 6 ? '候補　Ｂ' : value)], regions), /不正な項目/);
    assert.throws(() => exportPublicQuestions([HEADERS, [...row, 'ancient', 'ce_10', 'geo.china', '901..901']], regions), /分類が不正/);
});

test('round-trips validated passage CSV and rejects altered IDs and revisions', () => {
    const passage = samplePassage();
    const text = passagesToCsv([passage], context);
    assert.deepEqual(passagesFromCsv('\uFEFF' + text, context), [passage]);
    assert.throws(() => passagesFromCsv(text.replace('example,1,', 'example,2,'), context), /ID・リビジョン/);
    assert.throws(() => passagesFromCsv(text.replace('example,1,', 'modified,1,'), context), /ID・リビジョン/);
    assert.throws(() => passagesFromCsv(text.replace('passage_json\r\n', 'management_json\r\n'), context), /列名または列順/);
});

test('rejects duplicate passage IDs, foreign unit references, and management-only payload fields', () => {
    const passage = samplePassage();
    assert.throws(() => validatePassages([passage, passage], context), /2件目.*原文IDが重複/);
    assert.throws(() => validatePassages([{ ...passage, unit_id: 'other' }], context), /1件目/);
    assert.throws(() => validatePassages([{ ...passage, audit: 'review notes' }], context), /1件目/);
});

test('draft validation keeps pending flags and requires the same structural checks', () => {
    const draft = samplePassage();
    draft.patterns[0].reviewed = false;
    assert.throws(() => passagesToCsv([draft], context), /確認状態/);
    assert.deepEqual(validatePassages([draft], context, { drafts: true }), [draft]);
    assert.equal(draft.patterns[0].reviewed, false);
    draft.patterns[0].slots[0].blank_id = 'unknown';
    assert.throws(() => validatePassages([draft], context, { drafts: true }), /空欄参照/);
});

test('coverage distinguishes linked knowledge, assessed slots and units without passages', () => {
    const qa = exportPublicQuestions([BASE_HEADERS, row, ['quiz_b', ...row.slice(1)], ['quiz_c', ...row.slice(1)]], regions);
    const report = summarizeCoverage([samplePassage()], context, qa);
    assert.deepEqual(report.counts, { passages: 1, blank_candidates: 2, patterns: 1, assessment_slots: 2 });
    assert.deepEqual(report.units['unit-a'], { passages: 1, blanks: 2, patterns: 1 });
    assert.deepEqual(report.units_without_passages, ['unit-b']);
    assert.equal(report.dimensions.attributes['relation/result'], 1);
    assert.equal(report.dimensions.relationships.result, 1);
    assert.equal(report.dimensions.relationships_with_assessed_endpoints.result, 1);
    assert.deepEqual(report.knowledge.assessed_ids, ['knowledge_effect', 'knowledge_term']);
    assert.deepEqual(report.linked_questions, {
        mentioned_ids: ['quiz_a', 'quiz_b', 'unknown'],
        assessed_ids: ['quiz_a'],
        unmentioned_public_ids: ['quiz_c'],
        unassessed_public_ids: ['quiz_b', 'quiz_c'],
        unknown_reference_ids: ['unknown'],
        mention_rate: { matched: 2, total: 3, ratio: 2 / 3 },
        assessment_rate: { matched: 1, total: 3, ratio: 1 / 3 },
    });
});
