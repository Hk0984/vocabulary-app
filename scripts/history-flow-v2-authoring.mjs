// Offline authoring tools. Read explicit local files and write results to stdout.
import { lstat, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { csv } from './validate-study-data.mjs';
import { readFlowV2Assets } from './build-web.mjs';
import '../history-flow-v2.js';
import '../history-flow-v2-catalog.js';

const { BASE_HEADERS, HEADERS, defaults, validate } = globalThis.HistoryClassification;
const INPUT_LIMIT = 10_000_000;
const QUESTION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const PASSAGE_HEADERS = ['id', 'revision', 'passage_json'];

async function readLocal(file, extension) {
    if (!file || !extension.test(file) || /\.env|credential|secret|service.account|private.key|token|adminsdk/i.test(file)) {
        throw new Error('公開可能なローカルCSV・JSONファイルを指定してください。');
    }
    const stat = await lstat(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > INPUT_LIMIT) {
        throw new Error('10 MB以内の通常ファイルを指定してください。');
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(await readFile(file));
}

function publicHeaders(headers) {
    if (Array.isArray(headers)) {
        for (const expected of [BASE_HEADERS, HEADERS]) {
            if (expected.length === headers.length && expected.every((header, index) => header === headers[index])) {
                return expected;
            }
        }
    }
    throw new Error('世界史一問一答の公開9列または13列のデータを指定してください。');
}

function publicRows(input) {
    if (typeof input === 'string') {
        const rows = csv(input.replace(/^\uFEFF/, ''));
        if (!rows.length) throw new Error('公開データに問題がありません。');
        const headers = publicHeaders(Object.keys(rows[0]));
        return { headers, rows };
    }
    let values = input;
    if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
        const keys = Object.keys(input);
        if (keys.length === 1 && keys[0] === 'history') values = input.history;
        else if (keys.every(key => ['values', 'range', 'majorDimension'].includes(key)) &&
            (input.range === undefined || typeof input.range === 'string') &&
            (input.majorDimension === undefined || input.majorDimension === 'ROWS')) values = input.values;
    }
    if (!Array.isArray(values)) throw new Error('公開シートJSONには列見出しと行の配列が必要です。');
    const headers = publicHeaders(values[0]);
    const rows = values.slice(1).map((cells, index) => {
        if (!Array.isArray(cells) || cells.length > headers.length || cells.some(cell =>
            typeof cell !== 'string' && !(typeof cell === 'number' && Number.isFinite(cell)))) {
            throw new Error(`公開シートJSONのデータ行${index + 1}の列が不正です。`);
        }
        return Object.fromEntries(headers.map((header, column) => [header, String(cells[column] ?? '')]));
    });
    return { headers, rows };
}

export function exportPublicQuestions(input, regionMaster) {
    const { headers, rows } = publicRows(input);
    if (!rows.length) throw new Error('公開データに問題がありません。');
    const seen = new Set();
    const questions = rows.map((row, index) => {
        const choices = [row.choice1, row.choice2, row.choice3, row.choice4];
        const normalized = choices.map(choice => choice.normalize('NFKC').trim().replace(/\s+/gu, ' '));
        if (!QUESTION_ID.test(row.id) || seen.has(row.id) || !row.source_id.trim() || !row.question.trim() ||
            !/^[1-4]$/.test(row.answer) || normalized.includes('') || new Set(normalized).size !== 4) {
            throw new Error(`公開問題のデータ行${index + 1}に不正な項目または重複IDがあります。`);
        }
        let classification;
        try {
            classification = validate(headers.length === 9 ? defaults(row) : row, regionMaster);
        } catch (cause) {
            throw new Error(`公開問題のデータ行${index + 1}の分類が不正です。`, { cause });
        }
        seen.add(row.id);
        const answerIndex = Number(row.answer) - 1;
        return {
            id: row.id,
            source_id: row.source_id,
            question: row.question,
            correct_answer: choices[answerIndex],
            distractors: choices.filter((_, index) => index !== answerIndex),
            explanation: row.explanation,
            classification,
        };
    });
    return { schema_version: '1.0', input_columns: headers.length, questions };
}

export function validatePassages(passages, { regions, catalog }, { drafts = false } = {}) {
    if (!Array.isArray(passages) || !passages.length) throw new Error('長文教材を1件以上指定してください。');
    const units = new Set(catalog.units.map(unit => unit.id));
    const seen = new Set();
    for (const [index, raw] of passages.entries()) {
        try {
            let candidate = raw;
            if (drafts && Array.isArray(raw?.patterns)) {
                // Validate a temporary copy. Pending flags remain in the author's original draft.
                const patterns = raw.patterns.map(pattern => pattern?.reviewed === false
                    ? { ...pattern, reviewed: true } : pattern);
                candidate = { ...raw, patterns };
            }
            const passage = HistoryFlowV2.validatePassage(candidate, { regions, units });
            if (seen.has(passage.id)) throw new Error('原文IDが重複しています。');
            seen.add(passage.id);
        } catch (error) {
            throw new Error(`長文教材${index + 1}件目: ${error.message}`, { cause: error });
        }
    }
    return passages;
}

export function buildCatalog(passages, context) {
    const { regions, catalog } = context;
    const source = globalThis.HistoryFlowV2Catalog;
    const entries = (Array.isArray(passages) && passages.length === 0 ? passages
        : validatePassages(passages, context)).map(source.describePassage);
    const index = source.validateCatalog({ schema_version: '2.0', units: catalog.units, entries }, regions);
    const output = JSON.stringify(index) + '\n';
    if (Buffer.byteLength(output) > source.maxCatalogBytes) throw new Error('長文教材の一覧が容量上限を超えています。');
    return output;
}

export function passagesToCsv(passages, context) {
    const quote = value => /[,\r\n"]/.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value;
    const rows = validatePassages(passages, context).map(passage =>
        [passage.id, String(passage.revision), JSON.stringify(passage)].map(quote).join(','));
    const content = [PASSAGE_HEADERS.join(','), ...rows].join('\r\n') + '\r\n';
    if (Buffer.byteLength(content) > INPUT_LIMIT) throw new Error('CSVが10 MBを超えます。単元ごとに分割してください。');
    return content;
}

export function passagesFromCsv(text, context, { drafts = false } = {}) {
    const rows = csv(text.replace(/^\uFEFF/, ''), PASSAGE_HEADERS);
    const passages = rows.map((row, index) => {
        let passage;
        try {
            passage = JSON.parse(row.passage_json);
        } catch (cause) {
            throw new Error(`長文CSVのデータ行${index + 1}のJSONが不正です。`, { cause });
        }
        if (row.id !== passage?.id || row.revision !== String(passage?.revision)) {
            throw new Error(`長文CSVのデータ行${index + 1}のID・リビジョンがJSONと一致しません。`);
        }
        return passage;
    });
    return validatePassages(passages, context, { drafts });
}

export function planImport(incoming, baseline, context) {
    validatePassages(incoming, context, { drafts: true });
    if (incoming.length > 500) throw new Error('長文原文は一度に500件まで比較できます。');
    const existing = new Map(baseline.map(passage => [passage.id, passage]));
    const changes = { added: [], changed: [], unchanged: [], conflicts: [] };
    const units = new Map();
    for (const passage of incoming) {
        const { id, unit_id, revision, patterns } = passage;
        const previous = existing.get(id);
        const unchanged = previous && isDeepStrictEqual(passage, previous);
        const record = { id, unit_id, revision, awaiting_review: patterns.filter(pattern => !pattern.reviewed).map(pattern => pattern.id) };
        if (!previous) changes.added.push(record);
        else if (unchanged) changes.unchanged.push(record);
        else if (unit_id !== previous.unit_id || revision !== previous.revision + 1) {
            changes.conflicts.push({ ...record, previous_revision: previous.revision, previous_unit_id: previous.unit_id });
            continue;
        } else changes.changed.push({ ...record, previous_revision: previous.revision });
        if (unchanged) continue;
        if (!units.has(unit_id)) units.set(unit_id, []);
        units.get(unit_id).push(id);
    }
    return { ...changes, units: Object.fromEntries(units) };
}

const looseLabel = text => HistoryFlowV2.normalize(text).replace(/[\s\p{P}]/gu, '');
export function reviewSignals(incoming, baseline, context) {
    validatePassages(incoming, context, { drafts: true });
    const idsByLabel = new Map(), labelsById = new Map();
    for (const passage of [...baseline, ...incoming]) for (const blank of passage.blanks) {
        const labels = [blank.answer, ...blank.aliases].map(looseLabel).filter(Boolean);
        for (const id of blank.knowledge_ids ?? []) {
            if (!labelsById.has(id)) labelsById.set(id, new Set());
            for (const label of labels) {
                labelsById.get(id).add(label);
                if (!idsByLabel.has(label)) idsByLabel.set(label, new Set());
                idsByLabel.get(label).add(id);
            }
        }
    }
    const patterns = incoming.flatMap(passage => {
        const blanks = new Map(passage.blanks.map(blank => [blank.id, blank]));
        return passage.patterns.map(pattern => {
            const active = new Set(pattern.slots.map(slot => slot.blank_id));
            const masked = passage.body.replace(/\{\{([^}]+)\}\}/g,
                (_, id) => active.has(id) ? '\uFFFF' : blanks.get(id).answer);
            const visible = looseLabel(passage.title + '\uFFFF' + masked);
            const flags = pattern.slots.flatMap(({ blank_id: id, format }) => {
                const blank = blanks.get(id);
                const flags = [];
                if ([blank.answer, ...blank.aliases].map(looseLabel).some(label => label && visible.includes(label))) {
                    flags.push({ blank_id: id, signal: 'visible_answer_or_alias' });
                }
                if (format === 'choice') {
                    const lengths = [blank.answer, ...blank.distractors.map(item => item.text)].map(item => item.length);
                    if (lengths[0] >= 12 && Math.max(...lengths) > Math.min(...lengths) * 2.5) {
                        flags.push({ blank_id: id, signal: 'choice_length_spread' });
                    }
                }
                return flags;
            });
            return { passage_id: passage.id, pattern_id: pattern.id, flags,
                editorial_status: pattern.reviewed ? 'marked_reviewed' : 'pending',
                semantic_review_required: ['evidence_scope', 'historical_accuracy', 'relationship_type',
                    'grammar', 'distractor_plausibility', 'semantic_uniqueness',
                    ...(pattern.slots.some(slot => slot.format === 'bank') ? ['bank_assignments'] : [])] };
        });
    });
    const divergences = mapping => [...mapping].filter(([, group]) => group.size > 1)
        .map(([key, group]) => ({ key, values: [...group].sort() }));
    return { patterns, same_label_multiple_knowledge_ids: divergences(idsByLabel),
        multiple_labels_per_knowledge_id: divergences(labelsById) };
}

function coverageRatio(matched, total) {
    return { matched, total, ratio: total === 0 ? null : matched / total };
}

export function summarizeCoverage(input, context, publicQuestions = null) {
    const passages = validatePassages(input, context);
    const units = new Map(context.catalog.units.map(({ id }) => [id, { passages: 0, blanks: 0, patterns: 0 }]));
    const dimensions = Object.fromEntries([
        'areas', 'periods', 'centuries', 'themes', 'axes', 'difficulties', 'pattern_difficulties', 'attributes',
        'relationships', 'relationships_with_assessed_endpoints',
    ].map(name => [name, Object.create(null)]));
    const increment = (table, key) => { table[key] = (table[key] ?? 0) + 1; };
    const mentioned = { questions: new Set(), knowledge: new Set() };
    const assessed = { questions: new Set(), knowledge: new Set() };
    const recordLinks = (target, item) => {
        for (const id of item.history_question_ids ?? []) target.questions.add(id);
        for (const id of item.knowledge_ids ?? []) target.knowledge.add(id);
    };
    let assessmentSlots = 0;
    let reviewedPatterns = 0;
    let patternCount = 0;
    const candidateAttributes = new Set();
    let blankCount = 0;
    for (const passage of passages) {
        const unit = units.get(passage.unit_id);
        unit.passages += 1;
        unit.blanks += passage.blanks.length;
        unit.patterns += passage.patterns.length;
        blankCount += passage.blanks.length;
        patternCount += passage.patterns.length;
        for (const area of passage.area_codes.split(';')) increment(dimensions.areas, area);
        for (const period of passage.period_codes.split(';')) increment(dimensions.periods, period);
        for (const century of passage.century_codes.split(';').filter(Boolean)) increment(dimensions.centuries, century);
        for (const theme of passage.themes) increment(dimensions.themes, theme);
        increment(dimensions.axes, passage.axis);
        increment(dimensions.difficulties, passage.difficulty);
        for (const relationship of passage.relationships ?? []) increment(dimensions.relationships, relationship.type);
        recordLinks(mentioned, passage);
        const blanks = new Map(passage.blanks.map(blank => [blank.id, blank]));
        for (const blank of passage.blanks) {
            candidateAttributes.add(blank.attribute);
            recordLinks(mentioned, blank);
        }
        const knowledgeByPattern = [];
        for (const pattern of passage.patterns) {
            if (pattern.reviewed) reviewedPatterns += 1;
            increment(dimensions.pattern_difficulties, pattern.difficulty);
            const patternKnowledge = new Set();
            for (const slot of pattern.slots) {
                const blank = blanks.get(slot.blank_id);
                assessmentSlots += 1;
                recordLinks(assessed, blank);
                for (const id of blank.knowledge_ids ?? []) patternKnowledge.add(id);
                increment(dimensions.attributes, blank.attribute);
            }
            knowledgeByPattern.push(patternKnowledge);
        }
        for (const { type, from, to } of passage.relationships ?? []) {
            if (knowledgeByPattern.some(knowledge => knowledge.has(from) && knowledge.has(to))) {
                increment(dimensions.relationships_with_assessed_endpoints, type);
            }
        }
    }

    const sorted = set => [...set].sort();
    const linkedQuestions = { mentioned_ids: sorted(mentioned.questions), assessed_ids: sorted(assessed.questions) };
    if (publicQuestions) {
        const publicIds = new Set(publicQuestions.questions.map(({ id }) => id));
        linkedQuestions.unmentioned_public_ids = sorted([...publicIds].filter(id => !mentioned.questions.has(id)));
        linkedQuestions.unassessed_public_ids = sorted([...publicIds].filter(id => !assessed.questions.has(id)));
        linkedQuestions.unknown_reference_ids = sorted([...mentioned.questions].filter(id => !publicIds.has(id)));
        linkedQuestions.mention_rate = coverageRatio(publicIds.size - linkedQuestions.unmentioned_public_ids.length, publicIds.size);
        linkedQuestions.assessment_rate = coverageRatio(publicIds.size - linkedQuestions.unassessed_public_ids.length, publicIds.size);
    }
    return {
        schema_version: '1.0',
        counts: { passages: passages.length, blank_candidates: blankCount, patterns: patternCount, assessment_slots: assessmentSlots },
        reviewed_pattern_flags: coverageRatio(reviewedPatterns, patternCount),
        units: Object.fromEntries(units),
        units_without_passages: [...units].filter(([, counts]) => counts.passages === 0).map(([id]) => id),
        dimensions,
        dimension_coverage: {
            units: coverageRatio([...units.values()].filter(unit => unit.passages).length, units.size),
            active_region_codes_direct: coverageRatio(
                [...context.regions.values()].filter(region => region.active && dimensions.areas[region.code]).length,
                [...context.regions.values()].filter(region => region.active).length),
            periods: coverageRatio(Object.keys(HistoryClassification.PERIOD_LABELS).filter(code => dimensions.periods[code]).length,
                Object.keys(HistoryClassification.PERIOD_LABELS).length),
            assessed_candidate_attributes: coverageRatio(Object.keys(dimensions.attributes).length, candidateAttributes.size),
            themes: Object.fromEntries(Object.entries(dimensions.themes)
                .map(([theme, count]) => [theme, coverageRatio(count, passages.length)])),
        },
        knowledge: { mentioned_ids: sorted(mentioned.knowledge), assessed_ids: sorted(assessed.knowledge) },
        linked_questions: linkedQuestions,
    };
}

const json = data => JSON.stringify(data, null, 2) + '\n';

async function readPublicInput(file, regions) {
    const text = await readLocal(file, /\.(csv|json)$/i);
    return exportPublicQuestions(/\.json$/i.test(file) ? JSON.parse(text) : text, regions);
}

async function main([command, ...args]) {
    const regions = HistoryClassification.validateMaster(JSON.parse(await readFile(new URL('../history-regions.json', import.meta.url), 'utf8')));
    if (command === 'export-qa' && args.length === 1) return json(await readPublicInput(args[0], regions));

    const usage = '使用法: node scripts/history-flow-v2-authoring.mjs export-qa 公開一問一答.csv|json\n' +
        '       node scripts/history-flow-v2-authoring.mjs validate|validate-draft|to-csv|catalog 長文.json [...]\n' +
        '       node scripts/history-flow-v2-authoring.mjs from-csv|from-csv-draft 長文.csv\n' +
        '       node scripts/history-flow-v2-authoring.mjs plan-import|review-signals [--baseline 資産ディレクトリ] 長文.json|csv [...]\n' +
        '       node scripts/history-flow-v2-authoring.mjs coverage [--qa 公開一問一答.csv|json] 長文.json [...]';
    const fromStdin = ['validate', 'validate-draft', 'catalog', 'to-csv'].includes(command) && args.length === 1 && args[0] === '-';
    const planning = ['plan-import', 'review-signals'].includes(command);
    if (!args.length || (!planning && !['validate', 'validate-draft', 'to-csv', 'from-csv', 'from-csv-draft', 'catalog', 'coverage'].includes(command))) throw new Error(usage);
    const catalog = JSON.parse(await readFile(new URL('../history-flow-v2-catalog.json', import.meta.url), 'utf8'));
    const context = { regions, catalog };
    if (command === 'from-csv' || command === 'from-csv-draft') {
        if (args.length !== 1) throw new Error(usage);
        const contents = args[0] === '-' ? await readStdin(INPUT_LIMIT) : await readLocal(args[0], /\.csv$/i);
        return json(passagesFromCsv(contents, context, { drafts: command === 'from-csv-draft' }));
    }
    const baselineDirectory = planning && args[0] === '--baseline' ? args.splice(0, 2)[1] : null;
    const publicQuestions = command === 'coverage' && args[0] === '--qa'
        ? await readPublicInput(args.splice(0, 2)[1], regions) : null;
    if (!args.length) throw new Error(usage);
    const passages = [];
    for (const file of args) {
        if (planning && /\.csv$/i.test(file)) {
            passages.push(...passagesFromCsv(await readLocal(file, /\.csv$/i), context, { drafts: true }));
            continue;
        }
        const contents = fromStdin ? await readStdin(command === 'catalog' ? 64 * 1024 * 1024 : INPUT_LIMIT)
            : await readLocal(file, /\.json$/i);
        const value = JSON.parse(contents);
        if (Array.isArray(value)) {
            for (const passage of value) passages.push(passage);
        } else {
            passages.push(value);
        }
    }
    if (planning) {
        const baseline = [...await readFlowV2Assets(baselineDirectory ?? fileURLToPath(new URL('..', import.meta.url)))]
            .filter(([filename]) => filename.startsWith('history-flow-v2-content/'))
            .map(([, bytes]) => JSON.parse(bytes.toString('utf8')));
        return json(command === 'plan-import' ? planImport(passages, baseline, context) : reviewSignals(passages, baseline, context));
    }
    if (command === 'to-csv') return passagesToCsv(passages, context);
    if (command === 'catalog') return buildCatalog(passages, context);
    if (command === 'coverage') return json(summarizeCoverage(passages, context, publicQuestions));
    const drafts = command === 'validate-draft';
    const validated = validatePassages(passages, context, { drafts });
    const report = { validated_passages: validated.length };
    if (drafts) {
        report.pending_patterns = validated.reduce((count, passage) =>
            count + passage.patterns.filter(pattern => !pattern.reviewed).length, 0);
    }
    return json(report);
}

async function readStdin(limit = INPUT_LIMIT) {
    const chunks = [];
    let size = 0;
    for await (const chunk of process.stdin) {
        size += chunk.length;
        if (size > limit) throw new Error('標準入力の長文データが上限を超えます。');
        chunks.push(chunk);
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        process.stdout.write(await main(process.argv.slice(2)));
    } catch (error) {
        console.error(error instanceof SyntaxError ? 'JSONの構文が不正です。' : error.message);
        process.exitCode = 1;
    }
}
