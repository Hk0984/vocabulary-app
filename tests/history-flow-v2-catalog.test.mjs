import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import '../attribute-tags.js';
import '../history-classification.js';
import '../history-flow-v2.js';
import '../history-flow-v2-catalog.js';

const catalog = globalThis.HistoryFlowV2Catalog;
const readJson = async name => JSON.parse(await readFile(new URL('../' + name, import.meta.url), 'utf8'));
const regionsJson = await readJson('history-regions.json');
const regions = HistoryClassification.validateMaster(regionsJson);
const original = await readJson(catalog.catalogFile);
const source = await readJson(catalog.pathFor(original.entries[0].id));

test('optional content metadata matches the original passage while old catalogs remain readable', () => {
    const context = { regions, units: new Set(original.units.map(unit => unit.id)) };
    const block = catalog.describePassage(source);
    const legacy = { ...block, patterns: block.patterns.map(({ content, ...pattern }) => pattern) };
    assert.doesNotThrow(() => catalog.validateCatalog({ ...original, entries: [legacy] }, regions));
    assert.equal(catalog.validateListedPassage(source, legacy, context).id, source.id);
    const mismatch = { ...block, patterns: block.patterns.map(pattern => ({ ...pattern, content: 0 })) };
    assert.throws(() => catalog.validateListedPassage(source, mismatch, context), /一致/);
});

test('catalog handles target-size metadata and rejects invalid paths, duplicates and extra records', () => {
    const entries = Array.from({ length: 500 }, (_, index) => ({
        ...original.entries[0], id: 'sizing_' + index
    }));
    const data = { ...original, entries };
    assert.ok(Buffer.byteLength(JSON.stringify(data)) <= catalog.maxCatalogBytes);
    assert.equal(catalog.validateCatalog(data, regions).entries.length, 500);
    assert.throws(() => catalog.validateCatalog({ ...data, entries: [...entries, entries[0]] }, regions), /一覧形式/);
    assert.throws(() => catalog.validateCatalog({ ...data, entries: [entries[0], entries[0]] }, regions), /一覧項目/);
    assert.throws(() => catalog.validateCatalog({ ...data, entries: [{ ...entries[0], body: 'private' }] }, regions), /一覧項目/);
    assert.throws(() => catalog.pathFor('../config/private'), /ID/);
});

test('loading is lazy, deduplicates concurrent requests, retries failure, and bounds cached bodies', async t => {
    const passages = Array.from({ length: 4 }, (_, index) => ({ ...source, id: 'cache_' + index }));
    const entries = passages.map(catalog.describePassage);
    const requests = [];
    let failCatalog = true;
    let failPassage = true;
    t.mock.method(globalThis, 'fetch', async relative => {
        const name = relative.slice(2);
        requests.push(name);
        if (name === catalog.catalogFile) {
            if (failCatalog) {
                failCatalog = false;
                return new Response(null, { status: 503 });
            }
            return Response.json({ ...original, entries });
        }
        if (name === 'history-regions.json') return Response.json(regionsJson);
        if (failPassage) {
            failPassage = false;
            return new Response(null, { status: 503 });
        }
        return Response.json(passages.find(passage => catalog.pathFor(passage.id) === name));
    });

    await assert.rejects(catalog.load(), /取得/);
    await Promise.all([catalog.load(), catalog.load()]);
    assert.deepEqual(requests, [catalog.catalogFile, 'history-regions.json', catalog.catalogFile, 'history-regions.json']);
    await assert.rejects(catalog.loadPassage(entries[0]), /取得/);
    const [first, same] = await Promise.all([catalog.loadPassage(entries[0]), catalog.loadPassage(entries[0])]);
    assert.equal(first, same);
    assert.equal(requests.filter(name => name === catalog.pathFor(first.id)).length, 2);
    for (const entry of entries.slice(1)) await catalog.loadPassage(entry);
    await catalog.loadPassage(entries[0]);
    assert.equal(requests.filter(name => name === catalog.pathFor(first.id)).length, 3);
    await assert.rejects(catalog.loadPassage({ ...entries[0], revision: 999 }), /一覧にありません/);
});
