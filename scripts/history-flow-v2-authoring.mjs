// Offline authoring tools. Read explicit local files and write results to stdout.
import { lstat, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { csv } from './validate-study-data.mjs';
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
    const entries = validatePassages(passages, context).map(source.describePassage);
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

export function passagesFromCsv(text, context) {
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
    return validatePassages(passages, context);
}

function coverageRatio(matched, total) {
    return { matched, total, ratio: total === 0 ? null : matched / total };
}

export function summarizeCoverage(input, context, publicQuestions = null) {
    const passages = validatePassages(input, context);
    const units = new Map(context.catalog.units.map(({ id }) => [id, { passages: 0, blanks: 0, patterns: 0 }]));
    const dimensions = Object.fromEntries([
        'areas', 'periods', 'themes', 'axes', 'difficulties', 'pattern_difficulties', 'attributes',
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
        for (const theme of passage.themes) increment(dimensions.themes, theme);
        increment(dimensions.axes, passage.axis);
        increment(dimensions.difficulties, passage.difficulty);
        for (const relationship of passage.relationships ?? []) increment(dimensions.relationships, relationship.type);
        recordLinks(mentioned, passage);
        const blanks = new Map(passage.blanks.map(blank => [blank.id, blank]));
        for (const blank of passage.blanks) recordLinks(mentioned, blank);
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
        '       node scripts/history-flow-v2-authoring.mjs from-csv 長文.csv\n' +
        '       node scripts/history-flow-v2-authoring.mjs coverage [--qa 公開一問一答.csv|json] 長文.json [...]';
    const fromStdin = ['validate', 'validate-draft'].includes(command) && args.length === 1 && args[0] === '-';
    if (!args.length || !['validate', 'validate-draft', 'to-csv', 'from-csv', 'catalog', 'coverage'].includes(command)) throw new Error(usage);
    const catalog = JSON.parse(await readFile(new URL('../history-flow-v2-catalog.json', import.meta.url), 'utf8'));
    const context = { regions, catalog };
    if (command === 'from-csv') {
        if (args.length !== 1) throw new Error(usage);
        return json(passagesFromCsv(await readLocal(args[0], /\.csv$/i), context));
    }
    const publicQuestions = command === 'coverage' && args[0] === '--qa'
        ? await readPublicInput(args.splice(0, 2)[1], regions) : null;
    if (!args.length) throw new Error(usage);
    const passages = [];
    for (const file of args) {
        const contents = fromStdin ? await readStdin() : await readLocal(file, /\.json$/i);
        const value = JSON.parse(contents);
        if (Array.isArray(value)) {
            for (const passage of value) passages.push(passage);
        } else {
            passages.push(value);
        }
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

async function readStdin() {
    const chunks = [];
    let size = 0;
    for await (const chunk of process.stdin) {
        size += chunk.length;
        if (size > INPUT_LIMIT) throw new Error('標準入力の長文データは10 MB以内で指定してください。');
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
