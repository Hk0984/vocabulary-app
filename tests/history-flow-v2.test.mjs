import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import '../history-classification.js';
import '../attribute-tags.js';
import '../history-flow.js';
import '../history-flow-v2.js';

const engine = globalThis.HistoryFlowV2;
const regions = globalThis.HistoryClassification.validateMaster(
    JSON.parse(await readFile(new URL('../history-regions.json', import.meta.url), 'utf8'))
);
const context = { regions, units: new Set(['sample_unit']) };

function candidate(id, answer, formats, extras = {}) {
    return {
        id, answer, formats, aliases: [], distractors: [], explanation: '前後の段落から判断します。',
        attribute: 'concept/institution', difficulty: 'basic', ...extras
    };
}

function slot(blank_id, format) {
    return { blank_id, format };
}

function sample() {
    return {
        schema_version: '2.0',
        id: 'synthetic_city',
        revision: 1,
        title: '架空都市の制度',
        unit_id: 'sample_unit',
        body: '架空都市は{{site}}で会合を開いた。\n\n{{reason}}を受け、{{goods}}を{{tax}}の対象にした。最後に{{unasked}}を整備した。',
        area_codes: 'geo.egypt',
        period_codes: 'medieval',
        century_codes: 'ce_12',
        time_ranges: '1101..1102',
        themes: ['economy', 'politics'],
        axis: 'chronological',
        difficulty: 'basic',
        length: 'short',
        explanation: '会合から制度整備までを確認します。',
        knowledge_ids: ['meeting'],
        relationships: [{ type: 'cause', from: 'meeting', to: 'reform', label: '会合が改革につながった。' }],
        timeline: [{ year: 1101, label: '会合' }, { year: 1102, label: '改革' }],
        blanks: [
            candidate('site', '広場', ['choice'], {
                distractors: [{ text: '倉庫', explanation: '会合を開いた場所とは異なります。' }, { text: '城壁' }]
            }),
            candidate('reason', '財政難', ['text'], {
                aliases: ['資金不足', 'AREA 1'], knowledge_ids: ['reform'], history_question_ids: ['hv1_sample', '123']
            }),
            candidate('goods', '塩', ['bank']),
            candidate('tax', '市税', ['bank']),
            candidate('unasked', '帳簿', ['text'])
        ],
        patterns: [
            { id: 'mixed', slots: [slot('goods', 'bank'), slot('reason', 'text'), slot('site', 'choice')],
                bank: ['塩', '鉄', '羊毛'], allow_reuse: false, difficulty: 'basic', reviewed: true },
            { id: 'shared', slots: [slot('goods', 'bank'), slot('tax', 'bank')],
                bank: ['塩', '市税', '通行税'], allow_reuse: false, difficulty: 'standard', reviewed: true },
            { id: 'alternate', slots: [slot('site', 'choice'), slot('tax', 'bank')],
                bank: ['市税', '通行税'], allow_reuse: false, difficulty: 'basic', reviewed: true }
        ]
    };
}

test('compiles reviewed slots in prose order and fills unused candidates with canonical answers', () => {
    const source = sample();
    assert.equal(engine.validatePassage(source, context), source);
    const exercise = engine.compile(source, 'mixed', engine.seededRandom('first-session'));
    assert.deepEqual(exercise.blanks.map(blank => [blank.id, blank.ordinal]), [['site', 1], ['reason', 2], ['goods', 3]]);
    assert.equal(exercise.segments.filter(segment => typeof segment === 'string').join(''),
        '架空都市はで会合を開いた。\n\nを受け、を市税の対象にした。最後に帳簿を整備した。');
    assert.equal(engine.completed(source),
        '架空都市は広場で会合を開いた。\n\n財政難を受け、塩を市税の対象にした。最後に帳簿を整備した。');
    assert.equal(exercise.completed, engine.completed(source));
    assert.deepEqual(new Set(exercise.blanks[0].choices), new Set(['広場', '倉庫', '城壁']));
    assert.throws(() => engine.compile(source, 'invented'), /確認済みのパターン/);
});

test('seeded choice and bank orders are fixed within a session and can vary across sessions', () => {
    const source = engine.validatePassage(sample(), context);
    const compile = seed => engine.compile(source, 'mixed', engine.seededRandom(seed));
    assert.deepEqual(compile('same'), compile('same'));
    const variants = Array.from({ length: 12 }, (_, index) => compile(index));
    assert.ok(new Set(variants.map(exercise => JSON.stringify(exercise.bank))).size > 1);
    assert.ok(new Set(variants.map(exercise => JSON.stringify(exercise.blanks[0].choices))).size > 1);
    assert.deepEqual(source.patterns[0].bank, ['塩', '鉄', '羊毛']);
});

test('mixed grading handles explicit text aliases, partial credit, and distractor explanations', () => {
    const exercise = engine.compile(engine.validatePassage(sample(), context), 'mixed');
    const partial = engine.grade(exercise, { reason: '　ＡＲＥＡ　１  ', goods: '塩', site: '倉庫' });
    assert.deepEqual([partial.correct, partial.total, partial.perfect], [2, 3, false]);
    assert.deepEqual(partial.results.map(result => result.correct), [false, true, true]);
    assert.equal(partial.results[0].distractorExplanation, '会合を開いた場所とは異なります。');
    assert.deepEqual(partial.results[1].knowledge_ids, ['reform']);
    assert.deepEqual(partial.results[1].history_question_ids, ['hv1_sample', '123']);
    assert.equal(engine.grade(exercise, { site: '広場', reason: '資金不足', goods: '塩' }).perfect, true);
    assert.equal(engine.grade(exercise, { site: '広場', reason: '財政', goods: '塩' }).perfect, false);
    assert.equal(engine.grade(exercise, { site: '広場', reason: '　', goods: '塩' }), null);
    assert.equal(engine.grade(exercise, { reason: '財政難', goods: '塩' }), null);
    assert.equal(engine.grade(exercise, { site: '偽の選択肢', reason: '財政難', goods: '塩' }), null);
    assert.equal(engine.grade(exercise, { site: '広場', reason: '財政難', goods: '偽の語句' }), null);
});

test('shared bank enforces reuse and exactly one normalized eligible answer per slot', () => {
    const source = sample();
    const exercise = engine.compile(engine.validatePassage(source, context), 'shared');
    assert.equal(engine.grade(exercise, { goods: '塩', tax: '塩' }), null);
    assert.equal(engine.grade(exercise, { tax: '市税', goods: '塩' }).perfect, true);

    source.blanks[3].answer = '塩';
    assert.throws(() => engine.validatePassage(source, context), /正答が重複/);
    source.patterns[1].allow_reuse = true;
    source.patterns[2].bank = ['塩', '通行税'];
    const reusable = engine.compile(engine.validatePassage(source, context), 'shared');
    assert.equal(engine.grade(reusable, { goods: '塩', tax: '塩' }).perfect, true);

    source.blanks[2].aliases = ['通行税'];
    assert.throws(() => engine.validatePassage(source, context), /正答1件/);
    source.blanks[2].aliases = [];
    source.patterns[1].bank.push('　塩　');
    assert.throws(() => engine.validatePassage(source, context), /語句が正規化後に重複/);
});

test('retry rotates reviewed patterns where available and can prioritize missed slots', () => {
    const source = engine.validatePassage(sample(), context);
    const pick = options => engine.selectPattern(source, { rng: engine.seededRandom(42), ...options });
    assert.equal(pick({ format: 'choice' }), null);
    assert.equal(pick({ format: 'bank', difficulty: 'basic' }), null);
    assert.equal(pick({ format: 'bank', previousId: 'shared' }).id, 'shared');
    assert.equal(pick({ format: 'mixed', previousId: 'mixed' }).id, 'alternate');
    assert.equal(pick({ format: 'mixed', previousId: 'mixed', preferredBlankIds: ['reason'] }).id, 'mixed');
});

test('validates references, review status, size bounds, and private-only fields', () => {
    const invalid = [
        [source => { source.revision = 0; }, /基本項目/],
        [source => { source.id = 'DifferentCase'; }, /基本項目/],
        [source => { source.unit_id = 'unknown'; }, /基本項目/],
        [source => { source.area_codes = 'geo.unknown'; }, /地域コード/],
        [source => { source.blanks[1].id = source.blanks[0].id; }, /空欄IDが重複/],
        [source => { source.body += '{{goods}}'; }, /それぞれ1回/],
        [source => { source.body += '{{unclosed'; }, /それぞれ1回/],
        [source => { source.body = source.body.replace('{{goods}}', '{{unknown}}'); }, /それぞれ1回/],
        [source => { source.blanks[0].attribute = 'concept'; }, /ラベル/],
        [source => { source.blanks[0].distractors.push({ text: ' 広場　' }); }, /正規化後に重複/],
        [source => { source.patterns[0].reviewed = false; }, /確認状態/],
        [source => { source.patterns[0].slots[0].format = 'text'; }, /参照または解答形式/],
        [source => { source.patterns[0].slots.push(slot('site', 'choice')); }, /パターン内で空欄が重複/],
        [source => { source.patterns[1].id = 'mixed'; }, /パターンIDが重複/],
        [source => { source.patterns[1].bank = ['市税', '鉄']; }, /正答1件/],
        [source => { delete source.patterns[1].allow_reuse; }, /再使用可否/],
        [source => { source.relationships[0].from = 'missing'; }, /知識IDの参照/],
        [source => { source.timeline.reverse(); }, /並び順/],
        [source => { source.timeline[0].year = 0; }, /0年不可/],
        [source => { source.internal_review = 'private'; }, /未定義の項目/],
        [source => { source.blanks = Array(21).fill(source.blanks[0]); }, /空欄候補数/],
        [source => { source.patterns = Array(13).fill(source.patterns[0]); }, /パターン数/],
        [source => {
            source.explanation = '長'.repeat(8000);
            for (const blank of source.blanks) {
                blank.explanation = '長'.repeat(4000);
                blank.distractors = [{ text: '別', explanation: '長'.repeat(4000) }];
            }
        }, /容量が上限/]
    ];
    for (const [mutate, reason] of invalid) {
        const source = sample();
        mutate(source);
        assert.throws(() => engine.validatePassage(source, context), reason);
    }
});

test('allows twenty candidates and caps a reviewed pattern at twelve active slots', () => {
    const source = sample();
    const pattern = { id: 'maximum', slots: [slot('reason', 'text'), slot('unasked', 'text')],
        difficulty: 'advanced', reviewed: true };
    for (let index = source.blanks.length; index < 20; index += 1) {
        const key = 'candidate_' + index;
        source.blanks.push(candidate(key, '記録' + index, ['text']));
        source.body += '追加の項目は{{' + key + '}}です。';
        if (pattern.slots.length < 12) pattern.slots.push(slot(key, 'text'));
    }
    source.patterns.push(pattern);
    assert.equal(engine.compile(engine.validatePassage(source, context), 'maximum').blanks.length, 12);
    pattern.slots.push(slot('candidate_19', 'text'));
    assert.throws(() => engine.validatePassage(source, context), /パターンの空欄参照/);
});
