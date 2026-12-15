import { readFile, writeFile, mkdir, readdir, lstat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import '../attribute-tags.js';
import '../history-classification.js';
import '../history-flow-v2.js';
import '../history-flow-v2-catalog.js';
import { loadHistoryQuizCsv, readHistoryQuizCsv } from './history-quiz-details.mjs';

const flowV2 = globalThis.HistoryFlowV2Catalog;
export const HISTORY_REVIEW_INDEX = flowV2.reviewIndexFile;
export const HISTORY_DEMO_SDK = ['firebase-app-compat.js', 'firebase-auth-compat.js', 'firebase-firestore-compat.js'];
export const WEB_FILES = Object.freeze([
    'index.html', 'style.css', 'script.js', 'study-ui.css', 'study-ui.js', 'history-config.js', 'history_questions.js',
    'study-progress.css', 'study-progress-core.js', 'study-progress-store.js', 'study-progress.js',
    'study-materials.js', 'study-material-links.js', 'study-srs.js', 'study-workspace.js', 'study-dashboard.js', 'study-chronicle.js',
    'history-classification.js', 'history-regions.json',
    'attribute-tags.js', 'choice-dictionary.json', 'history-flow.js', 'history-flow-ui.js', 'history-flow-data.json',
    'history-flow-config.js', 'history-flow-source.js',
    'history-flow-v2.js', 'history-flow-v2-catalog.js', 'history-flow-v2-ui.js', 'history-flow-v2-history.js',
    'history-flow-v2-client.js',
    'history-flow-v2.css', flowV2.catalogFile,
    'pwa.js', 'sw.js', 'manifest.json', 'icons/icon-192.png', 'icons/icon-512.png'
]);
const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const sha256 = data => createHash('sha256').update(data).digest('hex');
const secretPatterns = [
    /-----BEGIN (?:RSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/,
    /"type"\s*:\s*"service_account"/,
    /"private_key"\s*:\s*"[^"\r\n]+/,
    /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/,
    /\b(?:mfa\.[A-Za-z0-9_-]{50,}|[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,})\b/,
    /\bAKIA[0-9A-Z]{16}\b/
];

async function readPublicAsset(sourceDir, name, maxBytes = Infinity) {
    const source = path.join(sourceDir, name);
    const stat = await lstat(source);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink > 1 || stat.size > maxBytes) {
        throw new Error(`Unsafe source asset: ${name}`);
    }
    const content = await readFile(source);
    if (secretPatterns.some(pattern => pattern.test(content.toString('utf8')))) {
        throw new Error(`Possible credential in asset: ${name}; contents withheld`);
    }
    return content;
}

function parsePublicJson(content, name) {
    try {
        return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(content));
    } catch {
        throw new Error(`Invalid public JSON asset: ${name}; contents withheld`);
    }
}

async function readFlowV2Catalog(sourceDir, regionDir = sourceDir) {
    const stat = await lstat(sourceDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe passage source directory');
    const bytes = await readPublicAsset(sourceDir, flowV2.catalogFile, flowV2.maxCatalogBytes);
    const rawRegions = await readPublicAsset(regionDir, 'history-regions.json', 512 * 1024);
    const regions = globalThis.HistoryClassification.validateMaster(parsePublicJson(rawRegions, 'history-regions.json'));
    const catalog = flowV2.validateCatalog(parsePublicJson(bytes, flowV2.catalogFile), regions);
    if (catalog.entries.length) {
        const directory = await lstat(path.join(sourceDir, 'history-flow-v2-content'));
        if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error('Unsafe passage source directory');
    }
    return { bytes, rawRegions, catalog, regions };
}

export async function webSourceFiles(sourceDir) {
    const { catalog } = await readFlowV2Catalog(sourceDir);
    return [...WEB_FILES, ...catalog.entries.map(entry => flowV2.pathFor(entry.id))];
}

export async function readFlowV2Assets(assetDir, regionDir = projectRoot) {
    const { bytes, rawRegions, catalog, regions } = await readFlowV2Catalog(assetDir, regionDir);
    const assets = new Map([[flowV2.catalogFile, bytes], ['history-regions.json', rawRegions]]);
    const units = new Set(catalog.units.map(unit => unit.id));
    for (const entry of catalog.entries) {
        const name = flowV2.pathFor(entry.id);
        const content = await readPublicAsset(assetDir, name, flowV2.maxPassageBytes);
        flowV2.validateListedPassage(parsePublicJson(content, name), entry, { regions, units });
        assets.set(name, content);
    }
    return assets;
}

export async function buildWeb({ sourceDir = projectRoot, outputDir = path.join(projectRoot, 'dist/web'),
    publicConfig = null, historyQuizCsv = null, historyFlowReviewAssets = null, emulatorPreview = false,
    publishedBaseline = null } = {}) {
    const files = new Map();
    if (publishedBaseline && (publicConfig || historyQuizCsv || historyFlowReviewAssets || emulatorPreview)) {
        throw new Error('Published baseline requires unchanged public material and connections.');
    }
    const assets = await readFlowV2Assets(publishedBaseline ?? historyFlowReviewAssets ?? sourceDir, publishedBaseline ?? sourceDir);
    let verifyPublished;
    if (publishedBaseline) {
        const manifest = parsePublicJson(await readPublicAsset(publishedBaseline, 'release.json', 256 * 1024), 'release.json');
        if (!/^[a-f0-9]{20}$/.test(manifest.buildId) || !Array.isArray(manifest.files)) throw new Error('Invalid published inventory.');
        const entries = new Map(manifest.files.map(entry => [entry.name, entry]));
        if (entries.size !== manifest.files.length) throw new Error('Duplicate published inventory names.');
        verifyPublished = (name, bytes) => {
            const entry = entries.get(name);
            if (!entry || entry.bytes !== bytes.length || entry.sha256 !== sha256(bytes)) {
                throw new Error(`Published asset mismatch: ${name}`);
            }
            return bytes;
        };
        for (const [name, bytes] of assets) verifyPublished(name, bytes);
        for (const name of ['history-config.js', 'history-flow-config.js', 'history-flow-data.json']) {
            assets.set(name, verifyPublished(name, await readPublicAsset(publishedBaseline, name, 1024 * 1024)));
        }
        const details = 'history-quiz-details.json';
        if (entries.has(details)) {
            assets.set(details, verifyPublished(details, await readPublicAsset(publishedBaseline, details, 16 * 1024 * 1024)));
        }
    }
    if (historyFlowReviewAssets !== null) {
        const name = 'review-integrity.json';
        const hashes = parsePublicJson(await readPublicAsset(historyFlowReviewAssets, name, 128 * 1024), name);
        const entries = [...assets].filter(([filename]) => filename !== 'history-regions.json');
        if (!hashes || typeof hashes !== 'object' || Array.isArray(hashes) ||
            Object.keys(hashes).length !== entries.length ||
            entries.some(([filename, bytes]) => !Object.hasOwn(hashes, filename) || hashes[filename] !== sha256(bytes))) {
            throw new Error('Review passage assets do not match the prepared files');
        }
    }
    // Fixed shell files plus strictly named passages listed in the validated public catalog.
    for (const name of WEB_FILES) {
        const checked = assets.get(name);
        const source = checked ?? await readPublicAsset(sourceDir, name);
        files.set(name, !checked && publishedBaseline && /\.(?:js|css|html|json)$/.test(name)
            ? Buffer.from(source.toString('utf8').replace(/\r\n/g, '\n')) : source);
        assets.delete(name);
    }
    for (const [name, bytes] of assets) files.set(name, bytes);
    const { entries } = parsePublicJson(files.get(flowV2.catalogFile), flowV2.catalogFile);
    const reviewIndex = Buffer.from(JSON.stringify(entries.map(({ id }) =>
        flowV2.describeReview(parsePublicJson(files.get(flowV2.pathFor(id)), id)))) + '\n');
    if (reviewIndex.length > flowV2.maxReviewIndexBytes) throw new Error('Public review index exceeds its size limit');
    if (verifyPublished) verifyPublished(HISTORY_REVIEW_INDEX, reviewIndex);
    files.set(HISTORY_REVIEW_INDEX, reviewIndex);
    if (emulatorPreview) {
        if (publicConfig !== null || sourceDir === projectRoot) throw new Error('Use the isolated demo preview builder');
        for (const name of HISTORY_DEMO_SDK) files.set(name, await readPublicAsset(sourceDir, name, 1024 * 1024));
    }
    try {
        AttributeTags.dictionary(JSON.parse(files.get('choice-dictionary.json').toString('utf8')));
    } catch {
        throw new Error('Invalid choice dictionary; contents withheld');
    }
    if (publicConfig !== null) {
        const allowed=['spreadsheetId','sheetName','expectedIdPrefix','requireCurrentSchema'];
        if (!publicConfig || JSON.stringify(Object.keys(publicConfig).sort())!==JSON.stringify(allowed.sort()) ||
            typeof publicConfig.spreadsheetId!=='string' || !/^[A-Za-z0-9_-]+$/.test(publicConfig.spreadsheetId) ||
            typeof publicConfig.sheetName!=='string' || !publicConfig.sheetName.trim() || publicConfig.requireCurrentSchema!==true ||
            typeof publicConfig.expectedIdPrefix!=='string' || !/^hv1_[a-z][a-z0-9_]{1,40}_$/.test(publicConfig.expectedIdPrefix)) throw new Error('Invalid public-only new-environment configuration');
        const context={window:{}};
        try { vm.runInNewContext(files.get('history-config.js').toString('utf8'),context,{timeout:1000}); }
        catch { throw new Error('Existing browser configuration could not be read; contents withheld'); }
        const existing=context.window.HISTORY_QUESTIONS_CONFIG;
        if (!existing || typeof existing.apiKey!=='string' || !existing.apiKey || existing.spreadsheetId===publicConfig.spreadsheetId) throw new Error('A separate new public sheet and existing browser API configuration are required');
        const generated={apiKey:existing.apiKey,...publicConfig};
        const generatedText='window.HISTORY_QUESTIONS_CONFIG = Object.freeze('+JSON.stringify(generated)+');\n';
        if(secretPatterns.some(pattern=>pattern.test(generatedText)))throw new Error('Possible credential in public-only configuration; contents withheld');
        files.set('history-config.js',Buffer.from(generatedText));
    }
    if (historyQuizCsv !== null) {
        const regions = JSON.parse(files.get('history-regions.json').toString('utf8'));
        const { details, atlas } = await loadHistoryQuizCsv(historyQuizCsv, regions);
        const json = JSON.stringify({ details, atlas });
        if (secretPatterns.some(pattern => pattern.test(json))) throw new Error('Possible credential in quiz additions; contents withheld');
        const config = files.get('history-config.js').toString('utf8');
        files.set('history-config.js', Buffer.from(config + '\nwindow.HISTORY_QUIZ_DETAILS_ASSET = true;\n'));
        files.set('history-quiz-details.json', Buffer.from(json));
    }
    const sourceDigest = sha256(Buffer.concat([...files].map(([name, content]) =>
        Buffer.from(`${name}\0${sha256(content)}\n`))));
    const buildId = sourceDigest.slice(0, 20);
    const worker = files.get('sw.js').toString('utf8');
    const marker = 'const BUILD_ID = "source-v3";';
    if (worker.split(marker).length !== 2) throw new Error('Service worker build marker is missing or ambiguous');
    const hashMarker = 'const ASSET_HASHES = null;';
    if (worker.split(hashMarker).length !== 2) throw new Error('Service worker asset hash marker is missing or ambiguous');
    const assetHashes = Object.fromEntries([...files].filter(([name]) => name !== 'sw.js')
        .map(([name, content]) => ['./' + name, sha256(content)]));
    assetHashes['./'] = assetHashes['./index.html'];
    files.set('sw.js', Buffer.from(worker.replace(marker, `const BUILD_ID = "${buildId}";`)
        .replace(hashMarker, `const ASSET_HASHES = ${JSON.stringify(assetHashes)};`)));

    try {
        const stat = await lstat(outputDir);
        if (!stat.isDirectory() || stat.isSymbolicLink() || (await readdir(outputDir)).length) {
            throw new Error('Output must be a new or empty directory; existing files will not be removed');
        }
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
    await mkdir(outputDir, { recursive: true });
    for (const [name, content] of files) {
        const target = path.join(outputDir, name);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, content, { flag: 'wx' });
    }
    const inventory = [...files].map(([name, content]) => ({ name, bytes: content.length, sha256: sha256(content) }));
    await writeFile(path.join(outputDir, 'release.json'), JSON.stringify({ buildId, files: inventory }, null, 2) + '\n', { flag: 'wx' });
    return { buildId, files: [...files.keys(), 'release.json'] };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const args = process.argv.slice(2);
    let target='dist/web',configPath=null,historyQuizPath=null,historyFlowReviewAssets=null,publishedBaseline=null;
    for(let i=0;i<args.length;i+=2){if(!args[i+1])throw new Error('Missing argument');if(args[i]==='--out')target=args[i+1];else if(args[i]==='--history-public-config')configPath=args[i+1];else if(args[i]==='--history-quiz-csv')historyQuizPath=args[i+1];else if(args[i]==='--history-flow-v2-review-assets')historyFlowReviewAssets=args[i+1];else if(args[i]==='--published-baseline')publishedBaseline=args[i+1];else throw new Error('Unknown build option');}
    const outputDir = path.resolve(projectRoot, target);
    const relative = path.relative(path.join(projectRoot, 'dist'), outputDir);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Output must be a subdirectory of dist/');
    let publicConfig=null;
    if(configPath){
        const name=path.basename(configPath).toLowerCase(),stat=await lstat(configPath);
        if(!name.endsWith('.json')||/\.env|service.account|credentials|firebase-adminsdk/.test(name)||!stat.isFile()||stat.isSymbolicLink()||stat.nlink>1||stat.size>10000)throw new Error('Use a small non-secret public-only JSON configuration');
        try { publicConfig=JSON.parse(await readFile(configPath,'utf8')); }
        catch { throw new Error('Public-only configuration JSON is invalid; contents withheld'); }
    }
    if (historyQuizPath === null && publicConfig !== null) {
        const reviewedPath = path.join(projectRoot, 'config/history-quiz-reviewed.csv');
        try {
            await lstat(reviewedPath);
            historyQuizPath = reviewedPath;
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }
    }
    const historyQuizCsv = historyQuizPath === null ? null : await readHistoryQuizCsv(historyQuizPath);
    const result = await buildWeb({ outputDir, publicConfig, historyQuizCsv, historyFlowReviewAssets, publishedBaseline });
    console.log(`Prepared ${result.files.length} web files; build ${result.buildId}. No deployment performed.`);
}
