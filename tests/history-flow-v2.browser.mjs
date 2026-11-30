// Optional Chromium regression: node --test tests/history-flow-v2.browser.mjs
// Uses the local web artifact, isolated browser and replayed responses. UI_BROWSER
// can point to a Chrome, Chromium or Edge executable. No Firebase or Sheets access.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { buildWeb } from '../scripts/build-web.mjs';
import { csv } from '../scripts/validate-study-data.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const origin = 'https://history-flow.test';
const catalogFile = 'history-flow-v2-catalog.json';
const passagePath = 'history-flow-v2-content/';
const legacyRows = csv((await readFile(path.join(root, 'tests/fixtures/flow-admin.synthetic.csv'), 'utf8')).replace(/^\uFEFF/, ''));
const legacyHeaders = Object.keys(legacyRows[0]).slice(0, -2);
const legacyValues = [legacyHeaders, ...legacyRows.map(row => legacyHeaders.map(key => row[key]))];
const pending = new Map();
const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png' };
const requests = [];
const writes = [];
const routes = new Map();
let browser, socket, directory, artifact, files, sequence = 0, mobile = false;

function send(method, params = {}) {
    const id = ++sequence;
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            pending.delete(id);
            reject(Error(`DevTools timeout: ${method}`));
        }, 15000);
        pending.set(id, { resolve, reject, timer });
        socket.send(JSON.stringify({ id, method, params }));
    });
}

async function evaluate(expression) {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw Error((result.exceptionDetails.exception?.description || result.exceptionDetails.text).split('\n')[0]);
    return result.result.value;
}

async function waitFor(expression, description) {
    for (let attempt = 0; attempt < 150; attempt++) {
        if (await evaluate(expression)) return;
        await delay(30);
    }
    assert.fail(description);
}

function reply(requestId, data, type, status = 200, extraHeaders = []) {
    return send('Fetch.fulfillRequest', {
        requestId, responseCode: status,
        responseHeaders: [{ name: 'Content-Type', value: type }, { name: 'Cache-Control', value: 'no-store' }, ...extraHeaders],
        body: Buffer.from(data).toString('base64')
    });
}

async function intercept({ requestId, request }) {
    const url = new URL(request.url);
    if (request.method !== 'GET') writes.push(url.origin);
    if (request.method === 'GET' && url.origin === origin) {
        const name = url.pathname.slice(1) || 'index.html';
        if (files.has(name)) {
            requests.push(name);
            const response = routes.get(name)?.();
            const data = response ? JSON.stringify(response.body) : await readFile(path.join(artifact, name));
            return reply(requestId, data, mime[path.extname(name)], response?.status);
        }
    }
    if (request.method === 'GET' && url.origin === 'https://sheets.googleapis.com' &&
        decodeURIComponent(url.pathname).endsWith("/values/'history_flow_public'")) {
        requests.push('mock-legacy-flow');
        return reply(requestId, JSON.stringify({ values: legacyValues }), mime['.json'], 200,
            [{ name: 'Access-Control-Allow-Origin', value: origin }]);
    }
    return send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
}

before(async () => {
    const candidates = process.platform === 'win32'
        ? ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe']
        : process.platform === 'darwin'
            ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge']
            : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
    const binary = process.env.UI_BROWSER || candidates.find(existsSync);
    assert.ok(binary, 'Install Chrome/Chromium/Edge, or set UI_BROWSER');
    await mkdir(path.join(root, 'dist'), { recursive: true });
    directory = await mkdtemp(path.join(root, 'dist/history-flow-v2-'));
    artifact = path.join(directory, 'web');
    files = new Set((await buildWeb({ outputDir: artifact })).files);
    const profile = path.join(directory, 'profile');
    browser = spawn(binary, ['--headless=new', '--disable-gpu', '--disable-background-networking',
        '--disable-component-update', '--disable-sync', '--no-first-run', '--disable-extensions',
        '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { windowsHide: true, stdio: 'ignore' });
    let spawnError;
    browser.on('error', error => { spawnError = error; });
    let port;
    for (let attempt = 0; attempt < 100; attempt++) {
        if (spawnError) throw spawnError;
        if (browser.exitCode !== null || browser.signalCode !== null) break;
        try {
            port = (await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0];
            break;
        } catch {
            await delay(100);
        }
    }
    assert.ok(port, 'The isolated browser must start');
    const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    socket = new WebSocket(pages.find(page => page.type === 'page').webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    socket.onmessage = event => {
        const message = JSON.parse(event.data);
        if (message.method === 'Fetch.requestPaused') {
            void intercept(message.params).catch(() => send('Fetch.failRequest', {
                requestId: message.params.requestId, errorReason: 'Failed'
            }).catch(() => {}));
            return;
        }
        const item = pending.get(message.id);
        if (!item) return;
        pending.delete(message.id);
        clearTimeout(item.timer);
        if (message.error) item.reject(Error(message.error.message));
        else item.resolve(message.result);
    };
    await send('Page.enable');
    await send('Network.enable');
    await send('Network.setBypassServiceWorker', { bypass: true });
    await send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
        const mockAuth = () => ({ setPersistence: async () => {}, onAuthStateChanged(fn) {
            if (location.search === '?delay-auth') globalThis.finishMockAuth = () => fn(null);
            else queueMicrotask(() => fn(null));
        } });
        mockAuth.Auth = { Persistence: { LOCAL: 'mock' } };
        globalThis.firebase = { initializeApp: () => ({}), auth: mockAuth, firestore: () => ({}) };
        Object.defineProperty(navigator, 'serviceWorker', {
            value: { register: async () => ({ addEventListener() {} }) }
        });
    })()` });
    console.log('Local Chromium screenshots: ' + directory);
});

after(async () => {
    if (socket?.readyState === WebSocket.OPEN) {
        await send('Browser.close').catch(() => {});
        socket.close();
    }
    if (browser && browser.exitCode === null && browser.signalCode === null) {
        browser.kill();
        await new Promise(resolve => browser.once('exit', resolve));
    }
    if (directory) {
        await rm(path.join(directory, 'profile'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        await rm(artifact, { recursive: true, force: true });
    }
    assert.deepEqual(writes, [], 'No write request should leave a study session');
});

async function open(width, height, color = 'light', query = '') {
    mobile = width < 600;
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
    await send('Emulation.setTouchEmulationEnabled', { enabled: mobile });
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: color }] });
    await send('Page.navigate', { url: origin + '/' + query });
    await waitFor(`location.origin === ${JSON.stringify(origin)} && document.readyState === 'complete' &&
        document.querySelector('#homePage button[onclick="openHistoryFlow()"]')?.getClientRects().length`, 'Home was not shown');
}

async function click(selector) {
    const point = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el || el.disabled || !el.getClientRects().length) return null;
        el.scrollIntoView({ block: 'center', inline: 'nearest' });
        const box = el.getBoundingClientRect();
        const x = box.left + box.width / 2, y = box.top + box.height / 2;
        return el.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
    })()`);
    assert.ok(point, `Clickable control not found: ${selector}`);
    if (mobile) {
        await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
        await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } else {
        await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
        await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
    }
}

const node = selector => `document.querySelector(${JSON.stringify(selector)})`;
const visible = selector => `Boolean(${node(selector)}?.getClientRects().length)`;
const enabled = selector => `${visible(selector)} && !${node(selector)}.disabled`;
const content = selector => evaluate(`${node(selector)}?.textContent.trim()`);
const noOverflow = () => evaluate('document.documentElement.scrollWidth <= window.innerWidth');
const course = '#homePage button[onclick="openHistoryFlow()"]';
const blank = id => `#flowV2Passage button[data-blank-id="${id}"]`;
const answer = '#flowV2Editor button[data-choice]';
const articleRequests = () => requests.filter(name => name.startsWith(passagePath));

async function screenshot(name) {
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    await writeFile(path.join(directory, name + '.png'), Buffer.from(data, 'base64'));
}

const mingFile = passagePath + 'ming_ocean_voyages.json';
const mingTitle = '明初の宮廷と対外航海';
const settings = name => `#flowV2Settings select[name="${name}"]`;
const dataChoice = value => `${answer}[data-choice=${JSON.stringify(value)}]`;

async function openFlow() {
    await click('#headerMenuToggle');
    await waitFor(visible('#flowV2Open'), 'The long-passage entry was not shown in the header menu');
}

async function selectSetting(name, value) {
    const applied = await evaluate(`(() => {
        const select = ${node(settings(name))};
        if (!Array.from(select.options).some(option => option.value === ${JSON.stringify(value)})) return false;
        select.value = ${JSON.stringify(value)};
        select.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
    })()`);
    assert.ok(applied, `Missing value for ${name}`);
}

async function filterMing() {
    await selectSetting('unit', 'east_asia');
    await selectSetting('format', 'mixed');
    await selectSetting('count', '1');
    await selectSetting('mode', 'normal');
}

async function openMing(width, height, color) {
    await open(width, height, color);
    await openFlow();
    await click('#flowV2Open');
    await waitFor(enabled('#flowV2Start'), 'The long-passage settings did not load');
    await filterMing();
}

async function selectBlank(id) {
    await click(blank(id));
    assert.equal(await evaluate(`${node(blank(id))}.getAttribute('aria-pressed')`), 'true');
}

async function typeAnswer(value) {
    await click('#flowV2Input');
    assert.equal(await evaluate('document.activeElement?.id'), 'flowV2Input');
    await send('Input.insertText', { text: value });
}

test('legacy flow still starts through the home page and grades its own exercise at desktop width', async () => {
    requests.length = 0;
    await open(1280, 900);
    await click(course);
    await waitFor(enabled('#flowStart'), 'Legacy flow mock did not load');
    assert.equal(await evaluate(visible('#flowV2Open')), false);
    assert.match(await content('#flowStatus'), /61問/);
    assert.ok(requests.includes('mock-legacy-flow'));
    assert.ok(!requests.includes(catalogFile), 'Opening legacy flow should avoid requesting the long-passage catalog');
    await evaluate(`document.querySelector('#flow_type').value = 'contemporary';
        document.querySelector('#flow_type').dispatchEvent(new Event('change', { bubbles: true }));`);
    await click('#flowStart');
    await click('#flowChoices button');
    await waitFor(visible('#flowNext'), 'Legacy contemporary answer did not reach feedback');
    assert.match(await content('#flowExplanation'), /正解/);
    assert.equal(await noOverflow(), true);
});

test('the mobile preview opens from the menu and remains open after initial auth', async () => {
    await open(375, 812, 'light', '?delay-auth');
    assert.equal(await evaluate(visible('#flowV2Open')), false);
    await openFlow();
    assert.match(await content('#flowV2Open'), /試験版/);
    assert.ok(await evaluate(`(() => {
        const rect = ${node('#flowV2Open')}.getBoundingClientRect();
        return rect.left >= 0 && rect.right <= window.innerWidth && rect.height >= 44;
    })()`));
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
    assert.equal(await evaluate(visible('#flowV2Open')), false);
    assert.equal(await evaluate('document.activeElement.id'), 'headerMenuToggle');
    await openFlow();
    await click('#flowV2Open');
    await evaluate('finishMockAuth()');
    await waitFor(enabled('#flowV2Start'), 'The preview could not open from the menu');
    assert.equal(await evaluate(visible('#flowV2Open')), false);
    assert.match(await content('#flowV2SessionNote'), /試験版/);
});

test('the catalog and selected passage load lazily and each can be retried after a failure', async () => {
    requests.length = 0;
    for (const name of [catalogFile, mingFile]) {
        let failed = false;
        routes.set(name, () => {
            if (failed) return null;
            failed = true;
            return { status: 503, body: { message: 'synthetic failure' } };
        });
    }
    try {
        await open(375, 812);
        await openFlow();
        assert.ok(!requests.includes(catalogFile));
        await click('#flowV2Open');
        await waitFor(visible('#flowV2RetryLoad'), 'Catalog failure did not offer retry');
        assert.equal(requests.filter(name => name === catalogFile).length, 1);
        assert.deepEqual(articleRequests(), []);
        await click('#flowV2RetryLoad');
        await waitFor(enabled('#flowV2Start'), 'Catalog retry did not restore study settings');
        assert.equal(requests.filter(name => name === catalogFile).length, 2);
        assert.deepEqual(articleRequests(), []);
        await filterMing();
        await click('#flowV2Read');
        await waitFor(visible('#flowV2RetryLoad'), 'Passage failure did not offer retry');
        assert.deepEqual(articleRequests(), [mingFile]);
        await click('#flowV2RetryLoad');
        await waitFor(visible('#flowV2ReadPractice'), 'Passage retry did not restore reading');
        assert.equal(await content('#flowV2ReadingTitle'), mingTitle);
        assert.deepEqual(articleRequests(), [mingFile, mingFile]);
        assert.equal(await noOverflow(), true);
        await screenshot('reading-375');
    } finally {
        routes.clear();
    }
});

test('touch selects mixed blanks, moves a shared word, grades partial credit, and reviews the missed passage', async () => {
    requests.length = 0;
    await openMing(375, 812);
    assert.deepEqual(articleRequests(), []);
    await click('#flowV2Read');
    await waitFor(visible('#flowV2ReadPractice'), 'The completed passage did not load');
    const completed = await content('#flowV2ReadingText');
    for (const correct of ['南京', '北京', '鄭和']) assert.ok(completed.includes(correct));
    await click('#flowV2ReadPractice');
    await waitFor(visible(blank('capital')), 'Reading did not transition to practice for the same passage');
    assert.equal(await content('#flowV2WorkTitle'), mingTitle);
    assert.deepEqual(articleRequests(), [mingFile], 'Reading and exercise should share the loaded passage');
    assert.match(await content('#flowV2Answered'), /0\s*\/\s*4/);
    assert.equal(await evaluate(enabled('#flowV2Submit')), false);

    await selectBlank('capital');
    const bankOrder = await evaluate(`[...document.querySelectorAll(${JSON.stringify(answer)})].map(option => option.dataset.choice)`);
    await click(dataChoice('南京'));
    assert.match(await content(blank('capital')), /南京/);
    await selectBlank('old_capital');
    assert.equal(await evaluate(enabled(dataChoice('南京'))), false);
    await selectBlank('capital');
    assert.deepEqual(await evaluate(`[...document.querySelectorAll(${JSON.stringify(answer)})].map(option => option.dataset.choice)`), bankOrder);
    await click('#flowV2Clear');
    assert.doesNotMatch(await content(blank('capital')), /南京/);
    assert.match(await content('#flowV2Answered'), /0\s*\/\s*4/);
    await selectBlank('old_capital');
    await click(dataChoice('南京'));
    await selectBlank('capital');
    await click(dataChoice('洛陽'));
    await selectBlank('capital');
    await click(dataChoice('北京'));
    assert.match(await content(blank('capital')), /北京/);

    await selectBlank('commander');
    await typeAnswer(' ＺＨＥＮＧ　ＨＥ ');
    assert.match(await content('#flowV2Answered'), /3\s*\/\s*4/);
    await click('#flowV2FindUnanswered');
    assert.equal(await evaluate(`${node(blank('policy_summary'))}.getAttribute('aria-pressed')`), 'true');
    const passage = JSON.parse(await readFile(path.join(artifact, mingFile), 'utf8'));
    const policy = passage.blanks.find(item => item.id === 'policy_summary');
    await click(dataChoice(policy.distractors[0].text));
    assert.match(await content('#flowV2Answered'), /4\s*\/\s*4/);
    assert.equal(await evaluate(enabled('#flowV2FindUnanswered')), false);
    assert.equal(await noOverflow(), true);
    await click('#flowV2Submit');
    await waitFor(visible('#flowV2Review'), 'The passage did not reach grading');
    assert.match(await content('#flowV2ReviewTitle'), /3\s*\/\s*4/);
    const review = await content('#flowV2ReviewBody');
    for (const value of [policy.answer, policy.explanation, passage.explanation]) assert.ok(review.includes(value));
    assert.match(review, /年表/);
    assert.match(review, /歴史知識のつながり/);
    assert.equal(await evaluate('document.querySelectorAll(\'#flowV2ReviewBody li[data-correct="false"]\').length'), 1);
    assert.equal(await noOverflow(), true);
    await screenshot('graded-375');
    await click('#flowV2Next');
    await waitFor(visible('#flowV2Summary'), 'The session did not show a summary');
    assert.match(await content('#flowV2SummaryText'), /長文\s*1題.*空欄\s*3\s*\/\s*4/);
    await click('#flowV2Mistakes');
    await waitFor(visible(blank('capital')), 'Mistake review did not reopen the missed passage');
    assert.equal(await content('#flowV2WorkTitle'), mingTitle);
    assert.match(await content('#flowV2Answered'), /0\s*\/\s*4/);
    await selectBlank('capital');
    assert.equal(await evaluate(enabled(dataChoice('北京'))), true);
});

test('402 × 874 dark layout keeps all controls reachable and restores settings after reload', async () => {
    await openMing(402, 874, 'dark');
    assert.equal(await evaluate('getComputedStyle(document.body).backgroundColor'), 'rgb(18, 23, 31)');
    assert.equal(await noOverflow(), true);
    await click('#flowV2Start');
    await waitFor(visible(blank('policy_summary')), 'The mixed exercise did not load');
    assert.equal(await evaluate(`[...document.querySelectorAll('#flowV2Passage button')].every(button =>
        button.getBoundingClientRect().height >= 44)`), true);
    await selectBlank('policy_summary');
    const rows = await evaluate(`[...document.querySelectorAll(${JSON.stringify(answer)})].map(button => {
        const rect = button.getBoundingClientRect();
        return [rect.top, rect.height];
    })`);
    assert.ok(rows.length >= 3 && rows.every(([top, height], i) => height >= 44 && (!i || top > rows[i - 1][0])));
    await screenshot('dark-402');

    await selectBlank('commander');
    await typeAnswer('ていわ');
    await send('Emulation.setDeviceMetricsOverride', { width: 402, height: 500, deviceScaleFactor: 1, mobile: true });
    assert.equal(await noOverflow(), true);
    assert.equal(await evaluate('document.activeElement?.id'), 'flowV2Input');
    assert.equal(await evaluate(`${node('#flowV2Input')}.value`), 'ていわ');

    await open(402, 874, 'light');
    await openFlow();
    await click('#flowV2Open');
    await waitFor(enabled('#flowV2Start'), 'Settings did not return after reload');
    for (const [name, value] of [['unit', 'east_asia'], ['format', 'mixed'], ['count', '1']]) {
        assert.equal(await evaluate(`${node(settings(name))}.value`), value);
    }
});

test('desktop layout accepts reuse when the selected pattern permits it and displays full credit', async () => {
    const passage = JSON.parse(await readFile(path.join(artifact, mingFile), 'utf8'));
    const pattern = passage.patterns.find(item => item.id === 'mixed_route');
    pattern.allow_reuse = true;
    routes.set(mingFile, () => ({ body: passage }));
    try {
        await openMing(1280, 900);
        await click('#flowV2Start');
        await waitFor(visible(blank('capital')), 'The mixed exercise did not load');
        await selectBlank('old_capital');
        await click(dataChoice('南京'));
        await selectBlank('capital');
        assert.equal(await evaluate(enabled(dataChoice('南京'))), true);
        await click(dataChoice('南京'));
        assert.match(await content(blank('capital')), /南京/);
        await selectBlank('capital');
        await click(dataChoice('北京'));
        await selectBlank('commander');
        await typeAnswer('ていわ');
        await selectBlank('policy_summary');
        await click(dataChoice(passage.blanks.find(item => item.id === 'policy_summary').answer));
        await click('#flowV2Submit');
        await waitFor(visible('#flowV2Review'), 'The passage did not reach grading');
        assert.match(await content('#flowV2ReviewTitle'), /4\s*\/\s*4/);
        assert.match(await content('#flowV2ReviewTitle'), /完全正答/);
        assert.equal(await noOverflow(), true);
        await screenshot('graded-1280');
        await click('#flowV2Back');
        await waitFor(enabled('#flowStart'), 'The back control did not restore legacy flow');
    } finally {
        routes.clear();
    }
});

test('a 500-passage catalog opens without retrieving passage bodies', async () => {
    requests.length = 0;
    const catalog = JSON.parse(await readFile(path.join(artifact, catalogFile), 'utf8'));
    const example = catalog.entries.find(entry => entry.id === 'ming_ocean_voyages');
    const patterns = Array.from({ length: 5 }, (_, index) => ({
        ...example.patterns[0], id: 'pattern_' + index
    }));
    catalog.entries = Array.from({ length: 500 }, (_, index) => ({ ...example, id: 'synthetic_' + index, patterns }));
    const bytes = Buffer.byteLength(JSON.stringify(catalog));
    assert.ok(bytes < 512 * 1024);
    routes.set(catalogFile, () => ({ body: catalog }));
    try {
        await open(375, 812);
        await openFlow();
        const start = performance.now();
        await click('#flowV2Open');
        await waitFor(enabled('#flowV2Start'), 'The 500-passage catalog did not reach ready settings');
        const elapsed = Math.round(performance.now() - start);
        assert.deepEqual(articleRequests(), []);
        assert.equal(requests.filter(name => name === catalogFile).length, 1);
        assert.equal(await noOverflow(), true);
        console.log(`Mocked 500-passage catalog: ${bytes} bytes, ${elapsed} ms from opening to settings`);
    } finally {
        routes.clear();
    }
});

test('all 15 pilot passages can be studied in one run and the missed passage can be retried', async () => {
    const catalogBytes = await readFile(path.join(artifact, catalogFile));
    const catalog = JSON.parse(catalogBytes);
    assert.ok(catalog.entries.length >= 15 && catalog.entries.length <= 20);
    const byTitle = new Map(await Promise.all(catalog.entries.map(async entry => {
        const file = passagePath + entry.id + '.json';
        const bytes = await readFile(path.join(artifact, file));
        return [entry.title, { file, bytes: bytes.length, passage: JSON.parse(bytes) }];
    })));
    await open(402, 874, 'dark');
    await openFlow();
    requests.length = 0;
    await click('#flowV2Open');
    await waitFor(enabled('#flowV2Start'), 'Pilot catalog did not load');
    assert.deepEqual(articleRequests(), []);
    assert.equal(requests.filter(name => name === catalogFile).length, 1);
    for (const name of ['unit', 'area', 'period', 'century', 'theme', 'axis', 'difficulty', 'length', 'format']) {
        await selectSetting(name, '');
    }
    await selectSetting('mode', 'normal');
    await selectSetting('count', '20');
    await selectSetting('order', 'chronological');
    await click('#flowV2Start');
    const seen = new Set();
    let missed;
    for (let index = 0; index < catalog.entries.length; index++) {
        await waitFor(visible('#flowV2Submit'), 'Practice did not load');
        const title = await content('#flowV2WorkTitle');
        const entry = byTitle.get(title);
        assert.ok(entry && !seen.has(entry.file), title);
        seen.add(entry.file);
        const ids = await evaluate(`[...document.querySelectorAll('#flowV2Passage [data-blank-id]')].map(button => button.dataset.blankId)`);
        const answers = new Map(entry.passage.blanks.map(item => [item.id, item.answer]));
        assert.equal(articleRequests().length, index + 1, 'Only the active passage is loaded');
        let intentionallyWrong = index === 0;
        for (const id of ids) {
            await selectBlank(id);
            if (await evaluate(visible('#flowV2InputLabel'))) {
                await typeAnswer(intentionallyWrong ? '架空の誤答' : answers.get(id));
                intentionallyWrong = false;
            } else {
                const options = await evaluate(`[...document.querySelectorAll('#flowV2Options button:not(:disabled)')].map(button => button.dataset.choice)`);
                const word = intentionallyWrong ? options.find(value => !ids.some(slot => answers.get(slot) === value)) : answers.get(id);
                assert.ok(word, id);
                await click('#flowV2Options button[data-choice=' + JSON.stringify(word) + ']');
                intentionallyWrong = false;
            }
        }
        await click('#flowV2Submit');
        await waitFor(visible('#flowV2Review'), 'Pilot answer did not reach grading');
        const review = await content('#flowV2ReviewBody');
        assert.ok(review.includes(entry.passage.explanation), title);
        for (const id of ids) {
            assert.ok(review.includes(entry.passage.blanks.find(item => item.id === id).explanation), id);
        }
        assert.match(await content('#flowV2ReviewTitle'), index ? /完全正答/ : /部分点/);
        if (!index) missed = title;
        await click('#flowV2Next');
    }
    await waitFor(visible('#flowV2Summary'), 'Pilot run did not reach the summary');
    assert.match(await content('#flowV2SummaryText'), new RegExp(`長文 ${catalog.entries.length}題.*完全正答 ${catalog.entries.length - 1}題`));
    assert.deepEqual(new Set(articleRequests()), seen);
    await click('#flowV2Mistakes');
    await waitFor(visible('#flowV2Submit'), 'Missed passage did not reload');
    assert.equal(await content('#flowV2WorkTitle'), missed);
    assert.equal(articleRequests().length, catalog.entries.length + 1, 'Only the evicted missed passage is fetched again');
    const bodyBytes = [...byTitle.values()].reduce((total, item) => total + item.bytes, 0);
    console.log(`Pilot network: ${catalog.entries.length} passages, catalog ${catalogBytes.length} B, bodies ${bodyBytes} B; body GETs 0 before start, ${seen.size} during first run, 1 on review.`);
});
