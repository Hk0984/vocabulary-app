// Optional Chromium regression: node --test tests/history-flow-v2.browser.mjs
// Uses the local web artifact, isolated browser and replayed responses. UI_BROWSER
// can point to a Chrome, Chromium or Edge executable. No Firebase or Sheets access.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { buildWeb } from '../scripts/build-web.mjs';
import { csv } from '../scripts/validate-study-data.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const origin = 'https://history-flow.test';
const releaseCandidate = process.env.UI_RELEASE_CANDIDATE;
const releaseBaseline = process.env.UI_RELEASE_BASELINE;
const catalogFile = 'history-flow-v2-catalog.json';
const passagePath = 'history-flow-v2-content/';
const legacyRows = csv((await readFile(path.join(root, 'tests/fixtures/flow-admin.synthetic.csv'), 'utf8')).replace(/^\uFEFF/, ''));
const legacyHeaders = Object.keys(legacyRows[0]).slice(0, -2);
const syntheticLegacyValues = [legacyHeaders, ...legacyRows.map(row => legacyHeaders.map(key => row[key]))];
const legacyValues = process.env.UI_LEGACY_SNAPSHOT
    ? JSON.parse(await readFile(process.env.UI_LEGACY_SNAPSHOT, 'utf8')) : syntheticLegacyValues;
const vocabValues = [
    ['id', 'front', 'back', 'attribute'],
    [1, 'contribute', '貢献する', ''],
    [2, 'maintain', '維持する', ''],
    [3, 'compare', '比較する', ''],
    [4, 'demand', '要求する', '']
];
const syntheticHistoryValues = [
    [...globalThis.HistoryClassification.HEADERS],
    ['hv1_test_001', 'fixture', '財政難を補うために専売した品目はどれか。', '茶・絹', '米・麦', '塩・鉄', '金・銀',
        '3', '塩と鉄の専売によって財政を補った。', 'ancient', 'bce_02', 'geo.china', '-120..-119']
];
const historyValues = process.env.UI_QA_SNAPSHOT
    ? [syntheticHistoryValues[0], ...csv((await readFile(process.env.UI_QA_SNAPSHOT, 'utf8')).replace(/^\uFEFF/, ''))
        .map(row => syntheticHistoryValues[0].map(key => row[key]))] : syntheticHistoryValues;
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
    const state = await evaluate("({ status: document.getElementById('flowV2Status')?.textContent, availability: document.getElementById('flowV2Availability')?.textContent })");
    assert.fail(description + ' ' + JSON.stringify(state));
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
    if (request.method === 'GET' && url.origin === 'https://sheets.googleapis.com') {
        if (routes.has('offline-public-sheets')) return send('Fetch.failRequest', { requestId, errorReason: 'InternetDisconnected' });
        if (url.pathname === '/v4/spreadsheets/phase7-delivery' && url.searchParams.get('ranges') === "'chronicle_public'!A1:B502") {
            const result = routes.get('mock-chronicle-sheet')?.();
            return reply(requestId, JSON.stringify(result?.body ?? {}), mime['.json'], result?.status ?? 404,
                [{ name: 'Access-Control-Allow-Origin', value: origin }]);
        }
        const range = decodeURIComponent(url.pathname).split('/values/')[1];
        const titles = ['英単語・熟語', '古文単語'];
        const materialIndex = titles.findIndex(title => url.searchParams.get('ranges') === "'" + title + "'");
        const payload = materialIndex >= 0 ? { sheets: [{
            properties: { title: titles[materialIndex], sheetId: materialIndex },
            data: [{ rowData: vocabValues.map(row => ({ values: row.map(value => ({ formattedValue: String(value) })) })) }]
        }] } : range === "'history_flow_public'"
            ? { values: routes.get('mock-legacy-flow')?.() ?? legacyValues }
            : range === "'英単語・熟語'" || range === "'古文単語'" ? { values: vocabValues }
            : range === "'history_questions'" ? { values: historyValues }
            : !range && url.searchParams.get('fields') === 'sheets.properties' ? {
                sheets: ['英単語・熟語', '古文単語'].map((title, sheetId) => ({ properties: { title, sheetId } }))
            } : null;
        if (payload) {
            if (range === "'history_flow_public'") requests.push('mock-legacy-flow');
            return reply(requestId, JSON.stringify(payload), mime['.json'], 200,
                [{ name: 'Access-Control-Allow-Origin', value: origin }]);
        }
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
    artifact = releaseCandidate ? path.resolve(releaseCandidate) : path.join(directory, 'web');
    if (releaseCandidate) {
        const release = JSON.parse(await readFile(path.join(artifact, 'release.json'), 'utf8'));
        files = new Set([...release.files.map(file => file.name), 'release.json']);
    } else files = new Set((await buildWeb({ outputDir: artifact })).files);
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
        if (message.method === 'Runtime.exceptionThrown') console.error(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text);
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
    await send('Runtime.enable');
    await send('Network.enable');
    await send('Network.setBypassServiceWorker', { bypass: true });
    await send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
        const mockAuth = () => ({ setPersistence: async () => {}, onAuthStateChanged(fn) {
            if (location.search === '?delay-auth') globalThis.finishMockAuth = () => fn(null);
            else queueMicrotask(() => fn(location.search === '?study-ui' ? { uid: 'mock-guest', isAnonymous: true } : null));
        } });
        mockAuth.Auth = { Persistence: { LOCAL: 'mock' } };
        globalThis.firebase = { initializeApp: () => ({}), auth: mockAuth, firestore: () => ({}) };
        const fixtureUid = {
            '?learning-rotation': 'rotation-fixture',
            '?learning-dashboard': 'learning-fixture', '?learning-resume': 'resume-fixture',
            '?learning-srs': 'srs-fixture', '?learning-chronicle': 'chronicle-fixture', '?learning-timer': 'timer-fixture'
        }[location.search];
        if (fixtureUid) {
            const resumeFixture = location.search === '?learning-resume';
            const app = { options: { projectId: 'isolated-learning-test' } };
            const registered = uid => ({ uid, isAnonymous: false, email: uid + '@example.test', providerData: [{ providerId: 'password' }] });
            const uid = fixtureUid;
            const auth = { app, currentUser: registered(uid), setPersistence: async () => {},
                onAuthStateChanged(next) {
                    globalThis.learningAccount = uid => { auth.currentUser = uid ? registered(uid) : null; next(auth.currentUser); };
                    queueMicrotask(() => next(auth.currentUser));
                }
            };
            let sync = false;
            globalThis.learningNetwork = value => {
                sync = value;
                Object.defineProperty(navigator, 'onLine', { configurable: true, value });
                if (resumeFixture) sessionStorage.setItem('offline-study-fixture', JSON.stringify(!value));
            };
            if (resumeFixture && sessionStorage.getItem('offline-study-fixture') === 'true') learningNetwork(false);
            let loseAck = false;
            globalThis.loseStudyAck = () => { loseAck = true; };
            const firestore = () => ({ app, collection: name => collectionFor(name),
                async runTransaction(work) {
                    let wroteStudyCursor = false;
                    const result = await work({ get: async ref => ref.snapshot(),
                        set: (ref, data, options) => {
                            if (ref.id.startsWith('study.sync.v1.')) wroteStudyCursor = true;
                            ref.write(options?.merge ? { ...ref.snapshot().data(), ...data } : data);
                        } });
                    if (wroteStudyCursor && loseAck) { loseAck = false; throw Error('Lost study acknowledgement'); }
                    return result;
                }
            });
            function collectionFor(path) {
                const key = 'learning-test:' + path + '/';
                const filters = [];
                const makeDoc = id => ({ id, snapshot: () => {
                    const value = JSON.parse(sessionStorage.getItem(key + id));
                    return { id, exists: value !== null, data: () => value };
                }, write: value => sessionStorage.setItem(key + id, JSON.stringify(value)),
                    collection: name => collectionFor(path + '/' + id + '/' + name),
                    async get() {
                        return path === 'studyProgressSettings' ? { id, exists: true, data: () => ({ enabled: sync }) } : this.snapshot();
                    }
                });
                const result = { doc: makeDoc, orderBy: () => result, limit: () => result,
                    where(field, op, value) { filters.push([field, op, value]); return result; },
                    async get(options) {
                        if (resumeFixture && navigator.onLine === false && options?.source === 'server') throw new Error('offline');
                        const IDs = Object.keys(sessionStorage).filter(name => name.startsWith(key)).map(name => name.slice(key.length));
                        const docs = IDs.map(id => makeDoc(id).snapshot()).filter(doc => filters.every(([field, op, value]) => {
                            const actual = doc.data()[field];
                            return op === '==' ? actual === value : op === '>=' ? actual >= value : actual <= value;
                        }));
                        return { docs, forEach: action => docs.forEach(action) };
                    }
                };
                return result;
            }
            const authFactory = () => auth;
            authFactory.Auth = mockAuth.Auth;
            firestore.FieldValue = { serverTimestamp: () => Date.now() };
            globalThis.firebase = { initializeApp: () => app, auth: authFactory, firestore };
        }
        if (location.search === '?history-production') {
            const app = { options: { projectId: 'vocab-app-f6f57' } };
            const callbacks = [], attempts = new Map(), readUsers = [];
            let enabled = false, watch;
            const auth = { app, currentUser: null, setPersistence: async () => {}, onAuthStateChanged(fn) {
                callbacks.push(fn);
                queueMicrotask(() => fn(auth.currentUser));
            } };
            globalThis.historyUser = uid => {
                auth.currentUser = uid && { uid, email: uid + '@example.test', providerData: [{ providerId: 'password' }] };
                for (const fn of callbacks) fn(auth.currentUser);
            };
            globalThis.historyEnabled = value => {
                enabled = value;
                watch?.({ metadata: { fromCache: false }, data: () => ({ enabled }) });
            };
            globalThis.historySaved = () => attempts.size;
            globalThis.historyStateReads = () => readUsers.slice();
            const collection = name => name === 'historyFlowSettings' ? {
                doc: id => ({ onSnapshot(options, receive) {
                    if (id !== 'global') throw new Error('Unexpected settings document');
                    watch = receive;
                    queueMicrotask(() => globalThis.historyEnabled(enabled));
                    return () => { watch = undefined; };
                } })
            } : { doc: uid => ({ collection: path => ({
                doc(id) {
                    return { async get() {
                        readUsers.push(uid);
                        return { exists: true, data: () => ({ generation: 0, resetting: false }) };
                    }, async set(payload) { attempts.set(id, payload); } };
                },
                async get() { return { docs: [] }; },
                where() { return this; }, orderBy() { return this; }, limit() { return {
                    async get() { return { docs: [...attempts.values()].map(data => ({ data: () => data })) }; }
                }; }
            }) }) };
            const firestore = () => ({ app, collection });
            firestore.FieldValue = { serverTimestamp: () => ({ toMillis: () => Date.now() }) };
            const selectAuth = () => auth;
            selectAuth.Auth = mockAuth.Auth;
            globalThis.firebase = { initializeApp: () => app, auth: selectAuth, firestore };
        }
        if (location.hostname === 'history-flow.test') Object.defineProperty(navigator, 'serviceWorker', {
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
        if (!releaseCandidate) await rm(artifact, { recursive: true, force: true });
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
        document.querySelector('#mainNav button[onclick="openStudyTop()"]')?.getClientRects().length`, 'Home was not shown');
}

async function click(selector) {
    const point = await evaluate(`(async () => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el || el.disabled || !el.getClientRects().length) return null;
        el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        if (!el.isConnected) return null;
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
const home = '#mainNav button[onclick="openStudyTop()"]';
const course = '[data-study-genre="history_flow"]';
const progress = '#mainNav button[onclick="showPage(\'progressPage\')"]';

const blank = id => `#flowV2Passage button[data-blank-id="${id}"]`;
const answer = '#flowV2Editor button[data-choice]';
const articleRequests = () => requests.filter(name => name.startsWith(passagePath));

async function screenshot(name, fullPage = false) {
    await delay(180); // Capture the settled state after the shared button transition.
    const options = { format: 'png' };
    if (fullPage) {
        const { cssVisualViewport, cssContentSize } = await send('Page.getLayoutMetrics');
        Object.assign(options, { captureBeyondViewport: true, clip: {
            x: 0, y: 0, width: cssVisualViewport.clientWidth, height: cssContentSize.height, scale: 1
        } });
    }
    const { data } = await send('Page.captureScreenshot', options);
    await writeFile(path.join(directory, name + '.png'), Buffer.from(data, 'base64'));
}

const mingFile = passagePath + 'ming_ocean_voyages.json';
const mingTitle = '明初の宮廷と対外航海';
const settings = name => `#flowV2Settings select[name="${name}"]`;
const dataChoice = value => `${answer}[data-choice=${JSON.stringify(value)}]`;

async function openFlow() {
    await click(home);
    await waitFor(visible(course), 'The unified flow entry is missing from the learning list');
}

async function selectFormats(formats) {
    await evaluate(`(() => {
        const controls = [...document.querySelectorAll('#flowV2Formats input')];
        controls.forEach(input => { input.checked = ${JSON.stringify(formats)}.includes(input.value); });
        controls[0].dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
}
async function selectSetting(name, value) {
    if (name === 'format') {
        await selectFormats(value === 'mixed' ? ['bank', 'causal', 'text']
            : value === 'cloze' ? ['choice', 'bank', 'causal', 'text'] : [value]);
        return;
    }
    const applied = await evaluate(`(() => {
        const select = ${node(settings(name))};
        if (!Array.from(select.options).some(option => option.value === ${JSON.stringify(value)})) return false;
        const name = ${JSON.stringify(name)};
        const value = ${JSON.stringify(value)};
        const list = document.querySelector('[data-flow-list="' + name + '"]');
        if (list) {
            if (name === 'unit' || name === 'area') {
                document.querySelector('[name=flowScope][value="' + (value ? name : 'all') + '"]').checked = true;
            }
            for (const check of list.querySelectorAll('input')) check.checked = check.value === value;
        }
        select.value = value;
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
    await evaluate(`${node('#flowV2Settings [name="autoAdvance"]')}.checked=false`);
}

async function openMing(width, height, color) {
    await open(width, height, color);
    await openFlow();
    await click(course);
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

test('the unified course admits all 61 legacy rows and naturally grades a contemporary question', async () => {
    requests.length = 0;
    await open(1280, 900);
    await openFlow();
    await click(course);
    await waitFor(enabled('#flowV2Start'), 'Unified public material did not load');
    assert.match(await content('#flowV2Availability'), /教材 76題/);
    assert.equal(await evaluate(visible('#flowPage')), false);
    assert.ok(requests.includes('mock-legacy-flow'));
    assert.ok(requests.includes(catalogFile));
    await selectSetting('format', 'contemporary');
    await click('#flowV2Start');
    await waitFor(visible('#flowV2FChoices button'), 'Contemporary format did not open');
    await screenshot('contemporary-1280');
    await click('#flowV2FChoices button');
    await waitFor(enabled('#flowV2FNext'), 'Contemporary answer did not reach feedback');
    assert.match(await content('#flowV2FFeedback'), /正答/);
    assert.equal(await noOverflow(), true);
});

test('an existing 1.1 cloze uses the shared dock and keeps slot grading separate from contemporary', async () => {
    const order = Object.fromEntries(legacyHeaders.map(key => [key, '']));
    Object.assign(order, { id: 'legacy_cloze_ui', type: 'cloze', question: '中国史の検証教材。「{first}」と「{second}」。',
        item1_id: 'first', item1_text: JSON.stringify({ mode: 'choice', choices: [
            { id: 'true_choice', text: '正解語', correct: true }, { id: 'wrong_choice', text: '誤答語', correct: false }
        ] }), item2_id: 'second', item2_text: JSON.stringify({ mode: 'input', accepted: ['漢文', 'かんぶん'] }),
        explanation: '旧教材の解説', period_codes: 'ancient', century_codes: 'bce_02',
        area_codes: 'geo.china', time_ranges: '-120..-119' });
    routes.set('mock-legacy-flow', () => [legacyHeaders, legacyHeaders.map(key => order[key])]);
    try {
        await open(390, 844);
        await evaluate("localStorage.removeItem('history-flow-v2-settings')");
        await openFlow();
        await click(course);
        await waitFor(enabled('#flowV2Start'), 'Legacy 1.1 did not load');
        await selectFormats(['choice', 'text']);
        await selectSetting('order', 'chronological');
        await selectSetting('count', 'all');
        await waitFor(enabled('#flowV2Start'), 'Legacy 1.1 settings did not settle');
        // Keep this synthetic legacy question isolated through its existing classification.
        await selectSetting('period', 'ancient');
        await selectSetting('area', 'geo.china');
        await selectSetting('century', 'bce_02');
        await click('#flowV2Start');
        await waitFor(visible(blank('first')), 'Legacy cloze did not open');
        await selectBlank('first');
        await click(dataChoice('誤答語'));
        await selectBlank('second');
        await typeAnswer(' かんぶん ');
        await click('#flowV2Submit');
        assert.match(await content('#flowV2ReviewTitle'), /1 \/ 2/);
        assert.match(await content('#flowV2ReviewBody'), /正解語.*漢文.*旧教材の解説/s);
        await click('#flowV2Next');
        assert.match(await content('#flowV2ResultSummary'), /空欄正答率 50%（1\/2）/);
    } finally {
        routes.delete('mock-legacy-flow');
        await evaluate("localStorage.removeItem('history-flow-v2-settings')");
    }
});

test('the mobile menu groups account controls and the learning list stays open during initial auth', async () => {
    await open(375, 812, 'light', '?delay-auth');
    await click('#headerMenuToggle');
    await waitFor(visible('#headerAuthButton'), 'The menu did not show the login control');
    assert.ok(await evaluate(`(() => {
        const rect = ${node('#headerAuthButton')}.getBoundingClientRect();
        return rect.left >= 0 && rect.right <= window.innerWidth && rect.height >= 44;
    })()`));
    await screenshot('menu-375');
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
    assert.equal(await evaluate(visible('#headerAuthButton')), false);
    assert.equal(await evaluate('document.activeElement.id'), 'headerMenuToggle');
    await openFlow();
    await screenshot('study-top-375');
    await click(course);
    await evaluate('finishMockAuth()');
    await waitFor(enabled('#flowV2Start'), 'Unified settings did not survive initial auth');
    assert.match(await content('#flowV2Title'), /世界史の流れ/);
    await selectFormats(['choice', 'bank', 'causal', 'text', 'ordering', 'contemporary']);
    await waitFor(enabled('#flowV2Start'), 'All publication formats did not finish loading');
    await screenshot('flow-settings-375', true);
});

test('production history uses existing auth for save and analysis and responds to a global stop and restart', async () => {
    requests.length = 0;
    await open(402, 874, 'light', '?history-production');
    await evaluate("historyUser('outside')");
    await openFlow();
    await click(course);
    await waitFor(enabled('#flowV2Start'), 'Ordinary user could not open a study session');
    assert.equal(await evaluate(visible('#flowV2Demo')), false);
    assert.deepEqual(await evaluate('historyStateReads()'), []);

    await evaluate('historyEnabled(true)');
    await waitFor("!document.getElementById('flowV2Demo').hidden", 'Registered account was not enabled');
    assert.equal(await evaluate(visible('#flowV2DemoLogin')), false);
    await filterMing();
    await click('#flowV2Start');
    await waitFor(visible(blank('old_capital')), 'Production exercise did not open');
    await selectBlank('old_capital');
    await click(dataChoice('南京'));
    await selectBlank('capital');
    await click(dataChoice('北京'));
    await selectBlank('commander');
    await typeAnswer('架空の誤答');
    await selectBlank('policy_summary');
    await click(answer);
    await click('#flowV2Submit');
    await waitFor('historySaved() === 1', 'Production attempt was not saved exactly once');
    await click('#flowV2Work .study-toolbar button:last-child');
    await click(progress);
    await click('#flowV2DemoTitle');
    await click('#flowV2DemoLoad');
    await waitFor(`${node('#flowV2DemoReport')}.textContent.includes('長文演習数')`, 'Analysis did not load');
    assert.ok(requests.includes('history-flow-v2-review-index.json'));
    await screenshot('progress-history-402');
    await evaluate('historyEnabled(false)');
    await waitFor('!' + visible('#flowV2Demo'), 'History remained visible during the global stop');
    assert.equal(await content('#flowV2DemoReport'), '');
    assert.equal(await evaluate('historySaved()'), 1, 'Stopping access must preserve attempts');
    await evaluate('historyEnabled(true)');
    await waitFor(visible('#flowV2Demo'), 'History was not visible after restarting');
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
        await click(course);
        await waitFor(visible('#flowV2RetryLoad'), 'Catalog failure did not offer retry');
        assert.equal(requests.filter(name => name === catalogFile).length, 1);
        assert.deepEqual(articleRequests(), []);
        await click('#flowV2RetryLoad');
        await waitFor(enabled('#flowV2Start'), 'Catalog retry did not restore study settings');
        assert.equal(requests.filter(name => name === catalogFile).length, 2);
        assert.deepEqual(articleRequests(), []);
        await filterMing();
        await selectSetting('mode', 'read');
        await click('#flowV2Start');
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
    await selectSetting('mode', 'read');
    await click('#flowV2Start');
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
    assert.match(await content('#flowV2ResultSummary'), /空欄正答率 75%（3\/4）/);
    await screenshot('result-375');
    await click('#flowV2Mistakes');
    await waitFor(visible(blank('capital')), 'Mistake review did not reopen the missed passage');
    assert.equal(await content('#flowV2WorkTitle'), mingTitle);
    assert.match(await content('#flowV2Answered'), /0\s*\/\s*4/);
    await selectBlank('capital');
    assert.equal(await evaluate(enabled(dataChoice('北京'))), true);
});

test('402 × 874 dark layout keeps all controls reachable and restores settings after reload', async () => {
    await openMing(402, 874, 'dark');
    assert.equal(await evaluate('getComputedStyle(document.body).backgroundColor'), 'rgb(51, 51, 51)');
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
    await click(course);
    await waitFor(enabled('#flowV2Start'), 'Settings did not return after reload');
    assert.equal(await evaluate("document.querySelector('[data-flow-list=unit] input[value=east_asia]').checked"), true);
    assert.deepEqual(await evaluate("[...document.querySelectorAll('#flowV2Formats input:checked')].map(el=>el.value)"), ['bank', 'causal', 'text']);
    for (const [name, value] of [['count', '1']]) {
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
        await click('#flowV2Work .study-toolbar button:last-child');
        await click('#flowV2Back');
        await waitFor(visible(course), 'The back control did not restore the learning list');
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
        await click(course);
        await waitFor(visible('#flowV2Settings'), 'The 500-passage catalog did not load');
        await selectSetting('format', 'cloze');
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

test('all 15 pilot passages can be studied across runs and the missed passage can be retried', async () => {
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
    await click(course);
    await waitFor(enabled('#flowV2Start'), 'Pilot catalog did not load');
    assert.deepEqual(articleRequests(), []);
    assert.equal(requests.filter(name => name === catalogFile).length, 1);
    for (const name of ['unit', 'area', 'period', 'century', 'theme', 'axis', 'difficulty', 'length', 'content']) {
        await selectSetting(name, '');
    }
    await selectSetting('mode', 'normal');
    await selectSetting('format', 'cloze');
    await evaluate(`document.querySelector('[name=flowScope][value=unit]').checked = true;
        const units = [...document.querySelectorAll('[data-flow-list=unit] input')];
        units.forEach(unit => { unit.checked = true; });
        units[0].dispatchEvent(new Event('change', { bubbles: true }));`);
    await selectSetting('count', '10');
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
        let intentionallyWrong = index === 10;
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
        assert.match(await content('#flowV2ReviewTitle'), index === 10 ? /部分点/ : /完全正答/);
        if (index === 10) missed = title;
        await click('#flowV2Next');
        if (index === 9) {
            await waitFor(visible('#flowV2Summary'), 'First run did not reach summary');
            assert.match(await content('#flowV2ResultSummary'), /10 \/ 10 題正解/);
            await click(await evaluate(visible('#flowV2Work')) ? '#flowV2Work .study-toolbar button:last-child' : '#flowV2Summary .study-link');
            await selectSetting('mode', 'untouched');
            await click('#flowV2Start');
        }
    }
    await waitFor(visible('#flowV2Summary'), 'Pilot run did not reach the summary');
    assert.match(await content('#flowV2ResultSummary'), /4 \/ 5 題正解/);
    assert.deepEqual(new Set(articleRequests()), seen);
    await click('#flowV2Mistakes');
    await waitFor(visible('#flowV2Submit'), 'Missed passage did not reload');
    assert.equal(await content('#flowV2WorkTitle'), missed);
    assert.equal(articleRequests().length, catalog.entries.length + 1, 'Only the evicted missed passage is fetched again');
    const bodyBytes = [...byTitle.values()].reduce((total, item) => total + item.bytes, 0);
    console.log(`Pilot network: ${catalog.entries.length} passages, catalog ${catalogBytes.length} B, bodies ${bodyBytes} B; body GETs 0 before start, ${seen.size} during both runs, 1 on review.`);
});

test('fixed editor, number navigation, auto-advance and Japanese composition share the same answers', async () => {
    await openMing(375, 812);
    await evaluate(`${node('#flowV2Settings [name="autoAdvance"]')}.checked=true`);
    await click('#flowV2Start');
    await waitFor(visible(blank('capital')), 'Mixed exercise did not load');
    const number = ordinal => `#flowV2BlankNav [data-ordinal="${ordinal}"]`;
    const dockBottom = () => evaluate(`${node('#flowV2AnswerPane')}.getBoundingClientRect().bottom`);
    const bottom = await dockBottom();
    await click(number(2));
    assert.equal(await dockBottom(), bottom);
    assert.equal(await evaluate(`${node('#flowV2Editor')}.parentElement.id`), 'flowV2AnswerPane');
    assert.equal(await evaluate(`getComputedStyle(${node('#flowV2Options')}).gridTemplateColumns.split(' ').length`), 2);
    await screenshot('shared-bank-375');
    await click(dataChoice('北京'));
    await click(number(1));
    await click(dataChoice('南京'));
    assert.match(await content('#flowV2EditorTitle'), /空欄 3.*記述式/);
    assert.equal(await evaluate(`${node(number(2))}.dataset.answered`), 'true');
    assert.match(await content(blank('capital')), /北京/);
    await screenshot('written-375');
    await click('#flowV2Input');
    await evaluate(`(() => {
        const input = ${node('#flowV2Input')};
        input.dispatchEvent(new CompositionEvent('compositionstart'));
        input.value = 'ていわ';
        input.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }));
    })()`);
    assert.match(await content('#flowV2Answered'), /2\s*\/\s*4/);
    await evaluate(`${node('#flowV2Input')}.dispatchEvent(new CompositionEvent('compositionend', { data: 'ていわ' }))`);
    assert.match(await content('#flowV2Answered'), /3\s*\/\s*4/);
    assert.match(await content('#flowV2EditorTitle'), /空欄 3/);
    await click('#flowV2InputConfirm');
    assert.match(await content('#flowV2EditorTitle'), /空欄 4.*因果関係/);
    const passage = JSON.parse(await readFile(path.join(artifact, mingFile), 'utf8'));
    const policy = passage.blanks.find(item => item.id === 'policy_summary').answer;
    assert.equal(await evaluate(`getComputedStyle(${node('#flowV2Options')}).gridTemplateColumns.split(' ').length`), 1);
    await click(dataChoice(policy));
    assert.equal(await evaluate(visible('#flowV2Review')), false);
    await click('#flowV2Submit');
    assert.match(await content('#flowV2ReviewTitle'), /4\s*\/\s*4/);
    assert.equal(await evaluate("document.querySelectorAll('#flowV2ReviewBody mark[data-correct=true]').length"), 4);
    assert.match(await content('#flowV2ReviewBody'), /因果関係図/);
});

test('ordering moves full statements, restores the starting order and grades only on confirmation', async () => {
    const source = legacyRows.find(row => row.type === 'ordering');
    const row = Object.fromEntries(legacyHeaders.map(key => [key, source[key]]));
    for (const field of legacyHeaders.filter(key => /^item\d_text$/.test(key) && row[key])) {
        row[field] += '。続いて、前後の経緯を比較するための検証用説明文がここに続く。';
    }
    routes.set('mock-legacy-flow', () => [legacyHeaders, legacyHeaders.map(key => row[key])]);
    await open(402, 874);
    await openFlow();
    await click(course);
    await waitFor(visible('#flowV2Settings'), 'Settings did not load');
    for (const name of ['unit', 'area', 'period', 'century', 'theme', 'axis', 'difficulty', 'length', 'content']) {
        await selectSetting(name, '');
    }
    await selectSetting('format', 'ordering');
    await selectSetting('mode', 'normal');
    await selectSetting('count', '1');
    await waitFor(enabled('#flowV2Start'), 'Ordering questions did not load');
    assert.match(await content('#flowV2Availability'), /想定解答 1件/);
    await click('#flowV2Start');
    const texts = () => evaluate("[...document.querySelectorAll('#flowV2OrderRows li p')].map(item=>item.textContent)");
    const original = await texts();
    await screenshot('ordering-402');
    const title = await content('#flowV2WorkTitle');
    assert.equal(title, row.question);
    const expected = row.answer.split(';').map(id => Object.keys(row).find(key => key.endsWith('_id') && row[key] === id))
        .map(key => row[key.replace('_id', '_text')]);
    await click('#flowV2OrderRows li:nth-child(1) button:nth-child(2)');
    assert.deepEqual((await texts()).slice(0, 2), [original[1], original[0]]);
    await click('#flowV2OrderReset');
    assert.deepEqual(await texts(), original);
    const endpoints = await evaluate(`[...document.querySelectorAll('#flowV2OrderRows .order-handle')].slice(0, 2)
        .map(handle => { const box = handle.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })`);
    await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [endpoints[0]] });
    await send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [endpoints[1]] });
    await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    assert.deepEqual((await texts()).slice(0, 2), [original[1], original[0]]);
    await click('#flowV2OrderReset');
    for (const [index, text] of expected.entries()) {
        let position = (await texts()).indexOf(text);
        while (position > index) {
            await click(`#flowV2OrderRows li:nth-child(${position + 1}) button:nth-child(1)`);
            position -= 1;
        }
    }
    assert.deepEqual(await texts(), expected);
    assert.equal(await evaluate(visible('#flowV2Review')), false);
    await click('#flowV2OrderSubmit');
    assert.match(await content('#flowV2ReviewTitle'), /完全正答/);
    assert.match(await content('#flowV2ReviewBody'), /正しい並び順.*あなたの並び順/s);
    await screenshot('ordering-graded-402');
    await click('#flowV2Next');
    assert.match(await content('#flowV2ResultSummary'), /並べ替え型 100%/);
    routes.delete('mock-legacy-flow');
});

test('twelve numbered blanks scroll horizontally and accept answers without moving the editor', async () => {
    const source = JSON.parse(await readFile(path.join(artifact, mingFile), 'utf8'));
    const catalog = JSON.parse(await readFile(path.join(artifact, catalogFile), 'utf8'));
    const blanks = Array.from({ length: 12 }, (_, index) => ({
        id: 'slot_' + (index + 1), answer: '解答' + (index + 1), aliases: [], distractors: [],
        explanation: '検証用の解答です。', attribute: 'concept/term', difficulty: 'basic', formats: ['text']
    }));
    const template = { ...source, blanks, body: blanks.map(blank => '説明文の検証には{{' + blank.id + '}}を入れます。').join('\n\n'),
        patterns: [{ id: 'large', reviewed: true, difficulty: 'basic',
            slots: blanks.map(blank => ({ blank_id: blank.id, format: 'text' })) }] };
    delete template.relationships;
    const entry = globalThis.HistoryFlowV2Catalog.describePassage(template);
    routes.set(catalogFile, () => ({ body: { ...catalog, entries: [entry] } }));
    routes.set(mingFile, () => ({ body: template }));
    try {
        await open(375, 812, 'dark');
        await openFlow();
        await click(course);
        await waitFor(visible('#flowV2Settings'), 'Settings did not load');
        await selectSetting('format', 'text');
        await selectSetting('mode', 'normal');
        await waitFor(enabled('#flowV2Start'), 'Text exercise settings did not complete');
        await click('#flowV2Start');
        await waitFor(visible('#flowV2BlankNav button'), 'Long exercise did not load');
        assert.equal(await evaluate("document.querySelectorAll('#flowV2BlankNav button').length"), 12);
        assert.equal(await evaluate(`(() => {
            const nav = document.getElementById('flowV2BlankNav');
            return nav.scrollWidth > nav.clientWidth;
        })()`), true);
        await click('#flowV2BlankNav [data-ordinal="12"]');
        assert.match(await content('#flowV2EditorTitle'), /空欄 12/);
        await evaluate(`(() => {
            const input = ${node('#flowV2Input')};
            for (const button of document.querySelectorAll('#flowV2BlankNav button')) {
                button.click();
                input.value = '解答' + button.dataset.ordinal;
                input.dispatchEvent(new InputEvent('input', { bubbles: true }));
            }
        })()`);
        assert.match(await content('#flowV2Answered'), /12\s*\/\s*12/);
        assert.equal(await evaluate(`${node('#flowV2Progress')}.value`), 12);
        assert.equal(await evaluate(visible('#flowV2Review')), false);
        await click('#flowV2Submit');
        assert.match(await content('#flowV2ReviewTitle'), /12\s*\/\s*12/);
        assert.match(await content('#flowV2AlternateNote'), /別パターンはありません/);
        assert.equal(await noOverflow(), true);
    } finally {
        routes.clear();
    }
});

test('real layout keeps the ordinary quiz controls fixed, preserves settings, and retries only mistakes', async () => {
    await open(390, 844, 'light', '?study-ui');
    await waitFor(visible('[data-study-genre="英単語・熟語"]'), 'Dynamic vocabulary genre is missing');
    await screenshot('study-top-390');
    await click('#catalogTools summary');
    assert.ok(await evaluate(visible('#studyMaterialSearch')));
    await click('#catalogTools summary');
    await click('[data-study-genre="英単語・熟語"]');
    await waitFor(enabled('#beginStudyButton'), 'Vocabulary settings did not load');
    await click('#settingsPage [data-setting=count][data-value="20"]');
    assert.ok(await evaluate('!document.getElementById("studyAdvanced").open'));
    assert.match(await content('#studyConditions'), /全範囲/);
    await screenshot('vocabulary-settings-390', true);
    await click('#beginStudyButton');
    await waitFor(visible('#choices button'), 'Vocabulary questions did not render');
    assert.equal(await evaluate(enabled('#nextButton')), false);
    const position = () => evaluate(`Math.round(${node('#nextButton')}.getBoundingClientRect().bottom)`);
    const bottom = await position();
    const choices = `[...document.querySelectorAll('#choices > button')]`;
    await screenshot('vocabulary-before-390');
    const verify = (correct, rows) => evaluate(`(() => {
        const words = ${JSON.stringify(vocabValues.slice(1))};
        const answer = words.find(row => row[1] === document.getElementById('question').textContent)[2];
        const options = ${choices};
        const selected = options.find(button => (button.textContent === answer) === ${correct});
        selected.click();
        return options.filter(button => button.classList.contains('correct')).length === ${rows};
    })()`);
    const missed = await content('#question');
    assert.equal(await verify(false, 1), true);
    assert.equal(await position(), bottom);
    assert.match(await content('#result'), /不正解/);
    await screenshot('vocabulary-after-390');
    await waitFor(enabled('#nextButton'), 'The first answer was not stored on the device');
    await click('#nextButton');
    for (let i = 1; i < vocabValues.length - 1; i++) {
        assert.equal(await verify(true, 1), true);
        await waitFor(enabled('#nextButton'), 'The answer was not stored on the device');
        await click('#nextButton');
    }
    assert.match(await content('#studyResultSummary'), /3 \/ 4/);
    assert.equal(await evaluate("document.querySelectorAll('#studyResultSummary details').length"), 1);
    await screenshot('result-vocabulary-390');
    await click('#reviewButton');
    await resizeQuiz(874, 402);
    assert.match(await content('#sessionProgress'), /1 \/ 1/);
    assert.equal(await content('#question'), missed);
    assert.ok(await verify(true, 1));
    await waitFor(enabled('#nextButton'), 'Review answer did not save');
    await click('#nextButton');
    assert.match(await content('#studyResultSummary'), /1 \/ 1/);
    await open(390, 844, 'light', '?study-ui');
    await waitFor(visible('[data-study-genre="英単語・熟語"]'), 'App reloaded without the learning list');
    await click('[data-study-genre="英単語・熟語"]');
    await waitFor(enabled('#beginStudyButton'), 'Saved settings did not finish loading');
    assert.equal(await evaluate(`${node('#settingsPage [data-setting=count][data-value="20"]')}.getAttribute('aria-pressed')`), 'true');
    await click(home);
    await click('[data-study-genre="古文単語"]');
    await waitFor(enabled('#beginStudyButton'), 'Another dynamically loaded genre did not open');
    assert.match(await content('#settingsGenre'), /古文/);
});

test('memory reveals each answer on request, moves the same questions to quiz, and supports reversal', async () => {
    await open(375, 812, 'light', '?study-ui');
    await waitFor(visible('[data-study-genre="英単語・熟語"]'), 'Vocabulary list did not load');
    await click('[data-study-genre="英単語・熟語"]');
    await waitFor(enabled('#beginStudyButton'), 'Vocabulary settings did not load');
    await click('[data-setting=activity][data-value=memory]');
    await screenshot('final-memory-settings-375');
    await click('#beginStudyButton');
    await waitFor(visible('#memoryReveal'), 'Memory mode is not visible');
    const original = await evaluate('JSON.stringify(studyWords.map(word => word.id))');
    const dock = await evaluate("document.querySelector('#memoryKnown').getBoundingClientRect().bottom");
    assert.equal(await evaluate(visible('#memoryBack')), false);
    assert.equal(await evaluate(enabled('#memoryKnown')), false);
    await screenshot('final-memory-hidden-375');
    await resizeQuiz(874, 402);
    assert.equal(await evaluate("getComputedStyle(document.querySelector('#studyQuiz')).display"), 'flex');
    await resizeQuiz(375, 812);
    await click('#memoryReveal');
    assert.equal(await evaluate(visible('#memoryBack')), true);
    assert.equal(await evaluate("document.querySelector('#memoryKnown').getBoundingClientRect().bottom"), dock);
    await screenshot('final-memory-revealed-375');
    await click('#memoryReveal');
    assert.equal(await evaluate(visible('#memoryBack')), false);
    for (const [i] of vocabValues.slice(1).entries()) {
        await click('#memoryReveal');
        await click(i === 0 ? '#memoryAgain' : '#memoryKnown');
        await waitFor(i === vocabValues.length - 2 ? visible('#memoryEnd') : 'currentIndex === ' + (i + 1),
            'The answer did not advance the memory session');
        assert.equal(await evaluate(visible('#memoryBack')), false);
    }
    assert.match(await content('#memorySummary'), /確認 4問.*まだ覚えていない 1問/);
    await screenshot('final-memory-summary-375');
    await click('#memoryToQuiz');
    await waitFor(visible('#choices button'), 'Quiz did not inherit the original questions');
    assert.equal(await evaluate('JSON.stringify(studyWords.map(word => word.id))'), original);
    await click('[aria-label="学習設定"]');
    await click('[data-setting=format][data-value=backToFront]');
    await click('#beginStudyButton');
    await click('#memoryReveal');
    assert.equal(await content('#question'), await evaluate('currentWord.back'));
    assert.equal(await content('#memoryBack'), await evaluate('currentWord.front'));
});

test('scheduled vocabulary review prioritizes overdue and today, respects limits, and keeps direction separate', async () => {
    await open(402, 874, 'light', '?learning-srs');
    await waitFor(visible('[data-study-genre="英単語・熟語"]'), 'Vocabulary list did not load');
    await click('[data-study-genre="英単語・熟語"]');
    await waitFor(enabled('#beginStudyButton'), 'Vocabulary settings did not load');
    await evaluate(`(async () => {
        const today = Date.parse('2026-12-13T10:00:00+09:00');
        Date.now = () => today;
        await recordAnswer(selectedGenreWords[0], true, selectedSheet, 'frontToBack', today - 2 * 86400000);
        await recordAnswer(selectedGenreWords[1], true, selectedSheet, 'frontToBack', today - 86400000);
        await recordMemorization(selectedGenreWords[2], 'frontToBack', false, today - 2000);
        await recordAnswer(selectedGenreWords[2], true, selectedSheet, 'frontToBack', today - 1000);
        return true;
    })()`);
    await click('#studyAdvanced > summary');
    await click('[data-setting=mode][data-value=recommended]');
    await evaluate(`(() => {
        document.getElementById('reviewNewLimit').value = '0';
        document.getElementById('reviewSessionLimit').value = '2';
        saveReviewLimits();
    })()`);
    await click('#beginStudyButton');
    await waitFor(visible('#choices button'), 'The scheduled review did not start');
    assert.equal(await evaluate('studyWords.map(word => word.id).join(",")'), '1,2');
    await click('[aria-label="学習設定"]');
    await click('[data-setting=mode][data-value=due]');
    await click('[data-setting=format][data-value=backToFront]');
    assert.equal(await evaluate("selectSpacedReview(selectedGenreWords, studySettings.format, true).length"), 0);
    await click(home);
    await waitFor(enabled('#studyStartToday'), 'The study top did not offer today’s review');
    await screenshot('final-review-due-402', true);
    await click('#studyStartToday');
    await waitFor(visible('#choices button'), 'Today’s review did not start from the study top');
    assert.equal(await evaluate('studyWords.map(word => word.id).join(",")'), '1,2');
});

test('long bilingual text stays inside the card, and only missed flashcards restart', async () => {
    await open(375, 812, 'light', '?study-ui');
    await waitFor(visible('[data-study-genre="古文単語"]'), 'Mock material list is missing');
    await click('[data-study-genre="古文単語"]');
    await waitFor(enabled('#beginStudyButton'), 'Mock material could not be opened');
    await evaluate(`(() => {
        const word = { ...selectedGenreWords[0],
            front: 'If it had not been for the unexpected delay, the result would have been quite different. '.repeat(12),
            back: '予期しない遅れがなければ結果はまったく違っていただろう、という過去の事実に反する仮定を表す。'.repeat(18) };
        studyChoicePool = selectedGenreWords;
        launchVocabularySession([word], 'memory');
    })()`);
    const dock = await evaluate("document.querySelector('#memoryKnown').getBoundingClientRect().bottom");
    await click('#memoryReveal');
    assert.ok(await noOverflow());
    assert.equal(await evaluate("document.querySelector('#memoryKnown').getBoundingClientRect().bottom"), dock);
    await click('#memoryAgain');
    await waitFor(visible('#memoryEnd'), 'The memory result did not open');
    await click('#memoryReview');
    await waitFor(visible('#memoryReveal'), 'The missed card did not restart');
    assert.equal(await evaluate('studyWords.length'), 1);
    assert.equal(await evaluate(visible('#memoryBack')), false);
});

test('search, bookmarks and cross-material study keep equal IDs separate and resume offline without duplicate saves', async () => {
    await open(402, 874, 'light', '?learning-resume');
    await waitFor("progressLoad.status === 'ready' && document.querySelector('#sheetList small')", 'Catalog and history are unavailable');
    const english = '[data-study-genre="英単語・熟語"]', classical = '[data-study-genre="古文単語"]';
    await evaluate(`(() => {
        const filter = document.getElementById('studyMaterialSearch');
        filter.value = '古文';
        filter.dispatchEvent(new Event('input'));
    })()`);
    assert.equal(await evaluate(visible(english)), false);
    assert.equal(await evaluate(visible(classical)), true);
    await evaluate(`(() => {
        const filter = document.getElementById('studyMaterialSearch');
        filter.value = '';
        filter.dispatchEvent(new Event('input'));
    })()`);
    await click('[aria-label="英単語・熟語 の単語を見る"]');
    await waitFor(visible('#materialWordList li'), 'Word list is missing');
    await evaluate(`(() => {
        const search = document.getElementById('materialWordSearch');
        search.value = 'contribute';
        search.dispatchEvent(new Event('input'));
    })()`);
    assert.equal(await evaluate("document.querySelectorAll('#materialWordList li').length"), 1);
    await click('#materialWordList button');
    await waitFor("document.querySelector('#materialWordList button')?.getAttribute('aria-pressed') === 'true'", 'Bookmark was not saved');
    await click('#materialBrowserBack');
    await click(english);
    await waitFor(enabled('#beginStudyButton'), 'Bookmarked genre could not open');
    await click('#studyAdvanced > summary');
    await click('[data-setting=mode][data-value=bookmarked]');
    await click('[data-setting=activity][data-value=memory]');
    await click('#beginStudyButton');
    await waitFor(visible('#memoryReveal'), 'Bookmarked-only study could not start');
    assert.equal(await evaluate('studyWords.map(word => word.front).join(",")'), 'contribute');
    await click('[aria-label="学習を終了"]');
    await waitFor(visible('#studyResume'), 'Paused session did not appear on the study top');
    await click('[aria-label="英単語・熟語 を横断学習に追加"]');
    await waitFor(`document.querySelector('[aria-label="英単語・熟語 を横断学習に追加"]')?.getAttribute('aria-pressed') === 'true'`, 'First textbook was not selected');
    await click('[aria-label="古文単語 を横断学習に追加"]');
    await waitFor(enabled('#studyAcross'), 'Two textbooks were not selected');
    await click('#studyAcross');
    await waitFor(enabled('#beginStudyButton'), 'Cross-material settings did not load');
    await click('[data-setting=activity][data-value=memory]');
    await click('#beginStudyButton');
    await waitFor(visible('#memoryReveal'), 'Mixed memory session did not start');
    const mixed = await evaluate(`studyWords.map(word => [word.materialId, word.id])`);
    assert.equal(mixed.length, 8);
    assert.equal(new Set(mixed.filter(([, id]) => id === 1).map(([material]) => material)).size, 2);
    await waitFor(`studyWorkspace.account(currentUser.uid).then(state => !!state?.snapshot && state.pending.length === 0)`, 'Initial records are not durable');
    const session = await evaluate('vocabularyCheckpoint.id');
    await evaluate('learningNetwork(false)');
    routes.set('offline-public-sheets', () => true);
    let restored = false;
    try {
        await click('#memoryReveal');
        await click('#memoryKnown');
        await waitFor('currentIndex === 1', 'Offline answer did not advance the session');
        await open(402, 874, 'light', '?learning-resume');
        await waitFor(visible('#studyResumeRows button'), 'Offline reload lost the checkpoint');
        const loaded = await evaluate(`(async () => {
            await resumeVocabulary(${JSON.stringify(session)});
            return { books: SHEETS.length, active: document.getElementById('studyPage').style.display === '',
                progress: progressLoad.status, note: document.getElementById('workspaceSyncStatus').textContent };
        })()`);
        await waitFor(visible('#memoryReveal'), 'Offline resume lost the cached materials ' + JSON.stringify(loaded));
        assert.equal(await evaluate('currentIndex'), 1);
        assert.deepEqual(await evaluate('studyWords.map(word => [word.materialId, word.id])'), mixed);
        assert.equal(await evaluate(visible('#memoryBack')), false);
        assert.equal(await evaluate('studyWorkspace.account(currentUser.uid).then(state => state.pending.length)'), 1);
        restored = true;
    } finally {
        routes.delete('offline-public-sheets');
        if (!restored) await evaluate('learningNetwork(true)');
    }
    await evaluate(`(async () => { loseStudyAck(); learningNetwork(true); await flushStudyActions(); })()`);
    assert.equal(await evaluate('studyWorkspace.account(currentUser.uid).then(state => state.pending.length)'), 1);
    await evaluate('flushStudyActions()');
    assert.equal(await evaluate('studyWorkspace.account(currentUser.uid).then(state => state.pending.length)'), 0);
    assert.equal(await evaluate(`(() => {
        const word = studyWords[0], path = 'learning-test:users/resume-fixture/progress/' + StudyMaterials.documentId(word);
        const row = JSON.parse(sessionStorage.getItem(path))[StudyMaterials.questionKey(word)];
        return row.directions.frontToBack.memory;
    })()`), 'known');
    await evaluate("learningAccount('resume-other')");
    await waitFor("currentUser?.uid === 'resume-other' && progressLoad.status === 'ready'", 'Second account did not load');
    assert.equal(await evaluate(visible('#studyResume')), false);
});

test('a saved one-question history session can be resumed from the study top', async () => {
    await open(402, 874, 'light', '?learning-resume');
    await waitFor("progressLoad.status === 'ready'", 'History account did not load');
    await click('[data-study-genre=history_questions]');
    await waitFor(enabled('#beginStudyButton'), 'History settings did not load');
    await click('#beginStudyButton');
    await waitFor(visible('#historyChoices button'), 'History one-question quiz did not display');
    const prompt = await content('#historyQuestion');
    await evaluate('openStudyTop()');
    await waitFor(
        `Array.from(document.querySelectorAll('#studyResumeRows .study-material-row')).some(row => row.textContent.includes('世界史一問一答'))`,
        'History checkpoint was not saved'
    );
    await evaluate(`studyWorkspace.account(currentUser.uid).then(state => resumeVocabulary(Object.values(state.sessions).find(plan => plan.history).id))`);
    await waitFor(visible('#historyChoices button'), 'History checkpoint did not resume');
    assert.equal(await content('#historyQuestion'), prompt);
    await click('#historyChoices button');
    await waitFor(enabled('#historyNext'), 'History answer was not saved');
    await click('#historyNext');
    assert.match(await content('#historySummary'), /1/);
});

test('the one-question history quiz uses the same stage and keeps the explanation in the scroll area', async () => {
    await open(430, 932, 'light', '?study-ui');
    await click(home);
    await click('[data-study-genre=history_questions]');
    await waitFor(enabled('#beginStudyButton'), 'History settings did not load');
    await screenshot('history-settings-430', true);
    await click('#beginStudyButton');
    await waitFor(visible('#historyChoices button'), 'History quiz did not load');
    const position = () => evaluate(`Math.round(${node('#historyNext')}.getBoundingClientRect().bottom)`);
    const bottom = await position();
    assert.equal(await evaluate(enabled('#historyNext')), false);
    await screenshot('history-before-430');
    await evaluate(`[...document.querySelectorAll('#historyChoices button')].find(button => button.textContent === '塩・鉄').click()`);
    assert.match(await content('#historyExplanationText'), /専売/);
    assert.equal(await position(), bottom);
    assert.equal(await evaluate(`Boolean(${node('#historyExplanation')}.closest('.study-scroll'))`), true);
    await screenshot('history-after-430');
    await click('#historyNext');
    assert.match(await content('#historySummary'), /1 \/ 1/);
});

test('unified settings support multiple formats, whole-answer budgeting, and the seven requested widths', async () => {
    for (const [width, height] of [[320, 568], [375, 667], [390, 844], [402, 874], [430, 932], [768, 660], [1280, 900]]) {
        await open(width, height, width === 1280 ? 'dark' : 'light');
        await evaluate("localStorage.removeItem('history-flow-v2-settings')");
        await openFlow();
        await click(course);
        await waitFor(enabled('#flowV2Start'), 'Unified settings could not start at ' + width);
        assert.equal(await noOverflow(), true, 'Settings overflow at ' + width);
        if (width === 320 || width === 1280) await screenshot('unified-settings-' + width, true);
        if (width === 320) {
            await click('#flowV2ToggleFormats');
            assert.equal(await evaluate(enabled('#flowV2Start')), false);
            assert.match(await content('#flowV2Availability'), /形式を選んで/);
            await click('#flowV2ToggleFormats');
            await click('[data-flow-segments=quantity] button[value=answers]');
            await click('[data-flow-segments=answers] button[value="10"]');
            await click('[data-flow-segments=order] button[value=registered]');
            assert.match(await content('#flowV2SettingsSummary'), /約10解答/);
            await selectFormats(['contemporary']);
            await waitFor(enabled('#flowV2Start'), 'The contemporary budget did not settle');
            await click('#flowV2Start');
            await waitFor(visible('#flowV2FChoices'), 'A budgeted run did not open');
            assert.match(await content('#flowV2Position'), /1 \/ 10 題/);
            assert.equal(await noOverflow(), true);
        }
        if (width === 430 || width === 768 || width === 1280) {
            await filterMing();
            await waitFor(enabled('#flowV2Start'), 'Long format metadata did not load at ' + width);
            await click('#flowV2Start');
            await waitFor(visible(blank('capital')), 'A reviewed mixed exercise did not open at ' + width);
            assert.equal(await noOverflow(), true, 'Exercise overflows at ' + width);
            assert.equal(await evaluate('scrollY'), 0);
            const fit = await evaluate(`(() => {
                const prose = ${node('#flowV2Workspace .study-scroll')}.getBoundingClientRect();
                const dock = ${node('#flowV2AnswerPane')}.getBoundingClientRect();
                return prose.height >= 80 && dock.bottom <= visualViewport.height + 1;
            })()`);
            assert.equal(fit, true, 'Both text and dock must fit at ' + width);
            if (width === 430 || width === 1280) await screenshot('longform-' + width);
        }
    }
});

test('release candidate uses the approved production corpus without eager passage downloads', {
    skip: !releaseCandidate || !process.env.UI_QA_SNAPSHOT
}, async () => {
    const bytes = await readFile(path.join(artifact, catalogFile));
    const { entries, units } = JSON.parse(bytes);
    assert.equal(entries.length, 276);
    const populated = units.filter(unit => entries.some(entry => entry.unit_id === unit.id));
    assert.equal(populated.length, 15);
    assert.equal(legacyValues.length - 1, 61);
    assert.equal(historyValues.length - 1, 1551);
    requests.length = 0;
    await open(402, 874, 'light', '?history-production');
    await evaluate("historyUser('release-fixture')");
    await waitFor("currentUser?.uid === 'release-fixture' && ['ready','error'].includes(progressLoad.status)",
        'The mock registered account did not finish loading');
    await openFlow();
    const started = performance.now();
    await click(course);
    await waitFor(enabled('#flowV2Start'), 'Production settings did not load');
    const setup = Math.round(performance.now() - started);
    assert.match(await content('#flowV2Availability'), /教材 337題/);
    assert.deepEqual(articleRequests(), []);
    const screenChanges = [];
    for (const { id } of populated) {
        const filterStart = performance.now();
        await selectSetting('unit', id);
        screenChanges.push(Math.round(performance.now() - filterStart));
        const count = entries.filter(entry => entry.unit_id === id).length;
        assert.match(await content('#flowV2Availability'), new RegExp(`教材 ${count}題`), id);
    }
    assert.deepEqual(articleRequests(), []);
    await selectSetting('unit', 'east_asia');
    await selectSetting('mode', 'read');
    await selectSetting('order', 'chronological');
    await selectSetting('count', '3');
    const firstYear = entry => Math.min(...globalThis.HistoryClassification.parseRanges(entry.time_ranges).map(([year]) => year));
    const ordered = entries.filter(entry => entry.unit_id === 'east_asia').sort((a, b) => firstYear(a) - firstYear(b));
    const readingStart = performance.now();
    await click('#flowV2Start');
    await waitFor(visible('#flowV2ReadingText'), 'The first chronological passage did not load');
    const firstRead = Math.round(performance.now() - readingStart);
    for (const [index, entry] of ordered.slice(0, 3).entries()) {
        await waitFor(`${visible('#flowV2ReadingTitle')} && ${node('#flowV2ReadingTitle')}.textContent === ${JSON.stringify(entry.title)}`,
            'Chronological sequence differed from the assigned dates');
        assert.equal(articleRequests().at(-1), passagePath + entry.id + '.json');
        assert.equal(articleRequests().length, index + 1);
        if (index < 2) await click('#flowV2ReadNext');
    }
    await click('#flowV2ReadingExit');
    await selectSetting('mode', 'normal');
    await selectSetting('count', '1');
    await selectFormats(['bank', 'causal', 'text']);
    await waitFor(enabled('#flowV2Start'), 'The selected subset of formats did not load');
    assert.ok(requests.includes('history-flow-v2-review-index.json'));
    await evaluate('historyEnabled(true)');
    await waitFor(`/保存/.test(${node('#flowV2SessionNote')}.textContent) &&
        !/セッション/.test(${node('#flowV2SessionNote')}.textContent)`, 'The isolated history switch did not activate');
    const reviewIndex = JSON.parse(await readFile(path.join(artifact, 'history-flow-v2-review-index.json'), 'utf8'));
    const formats = slot => slot.format === 'choice' && globalThis.HistoryFlowV2Catalog.isCausalAttribute(slot.attribute)
        ? 'causal' : slot.format;
    const eligible = entry => reviewIndex.find(row => row.id === entry.id).patterns.filter(pattern =>
        pattern.slots.every(slot => ['bank', 'causal', 'text'].includes(formats(slot))));
    const first = ordered.find(entry => eligible(entry).length);
    assert.ok(first);
    const patterns = eligible(first);
    const mixed = patterns.findIndex(pattern => new Set(pattern.slots.map(formats)).size > 1);
    assert.notEqual(mixed, -1, 'A real mixed pattern is needed for this check');
    const seed = Array.from({ length: 100 }, (_, i) => i / 100).find(value =>
        Math.floor(globalThis.HistoryFlowV2.seededRandom(`${value}:${first.id}:${first.revision}:pattern`)() * patterns.length) === mixed);
    assert.notEqual(seed, undefined);
    await evaluate(`Math.random = () => ${seed}`);
    await click('#flowV2Start');
    await waitFor(visible('#flowV2Submit'), 'The mixed-eligible practice did not load');
    const title = await content('#flowV2WorkTitle');
    const keys = await evaluate("[...document.querySelectorAll('#flowV2Passage [data-blank-id]')].map(el=>el.dataset.blankId)");
    const candidates = entries.filter(entry => entry.title === title && entry.unit_id === 'east_asia');
    const passages = await Promise.all(candidates.map(entry => readFile(path.join(artifact, passagePath, entry.id + '.json'), 'utf8').then(JSON.parse)));
    const passage = passages.find(item => keys.every(id => item.blanks.some(blank => blank.id === id)));
    assert.ok(passage);
    const keysToAnswers = new Map(passage.blanks.map(blank => [blank.id, blank.answer]));
    let madeMistake = false;
    const seenFormats = new Set();
    for (const id of keys) {
        await selectBlank(id);
        const format = /· ([BCD])/.exec(await content('#flowV2EditorTitle'))?.[1];
        assert.ok(format, 'An unselected format was offered');
        seenFormats.add(format);
        const correct = keysToAnswers.get(id);
        if (await evaluate(visible('#flowV2InputLabel'))) {
            await typeAnswer(madeMistake ? correct : '検証用誤答');
            madeMistake = true;
        } else {
            const options = await evaluate("[...document.querySelectorAll('#flowV2Options button:not(:disabled)')].map(el=>el.dataset.choice)");
            const wrong = !madeMistake && options.find(option => ![...keysToAnswers.values()].includes(option));
            await click(dataChoice(wrong || correct));
            madeMistake ||= Boolean(wrong);
        }
    }
    assert.ok(madeMistake);
    assert.ok(seenFormats.size >= 2, 'The released exercise must actually combine selected formats');
    await click('#flowV2Submit');
    assert.match(await content('#flowV2ReviewTitle'), /部分点/);
    await waitFor('historySaved() === 1', 'The released exercise did not save once');
    await click('#flowV2Next');
    await click('#flowV2Mistakes');
    await waitFor(visible('#flowV2Submit'), 'Session mistake review could not reopen the released exercise');
    assert.equal(await content('#flowV2WorkTitle'), title);
    await click('#flowV2StudyExit');
    await click(progress);
    await click('#flowV2DemoTitle');
    await click('#flowV2DemoLoad');
    await waitFor(`${node('#flowV2DemoReport')}.textContent.includes('完全正答 0/1')`,
        'Weakness analysis did not load the released exercise');
    assert.match(await content('#flowV2DemoReport'), /最大90試行/);
    assert.ok(await evaluate(visible('#flowV2DemoReview')), 'Released review candidates were not available');
    await open(402, 874, 'light', '?study-ui');
    await openFlow();
    await click('[data-study-genre=history_questions]');
    await waitFor(enabled('#beginStudyButton'), 'Approved one-question corpus did not load');
    assert.match(await content('#settingsMessage'), /1551問/);
    await click('#beginStudyButton');
    await waitFor(enabled('#historyChoices button'), 'An approved question did not render');
    await click('#historyChoices button');
    await waitFor(enabled('#historyNext'), 'An approved question did not grade');
    await click('#historyQuiz .study-toolbar button:first-child');
    await click('[data-study-genre="英単語・熟語"]');
    await waitFor(enabled('#beginStudyButton'), 'Existing vocabulary settings did not load');
    await click('#beginStudyButton');
    await click('#choices button');
    await waitFor(enabled('#nextButton'), 'Existing vocabulary did not grade');
    console.log('Production candidate timings', { initialSettingsMs: setup, maxUnitSettingMs: Math.max(...screenChanges),
        firstPassageMs: firstRead, catalogBytes: bytes.length, readingBodyRequests: 3 });
});

test('release candidate worker preserves the shell through an update and network loss', {
    skip: !releaseCandidate || !releaseBaseline
}, async () => {
    let served = path.resolve(releaseBaseline);
    let offline = false;
    const previous = JSON.parse(await readFile(path.join(served, 'release.json'), 'utf8'));
    const candidate = JSON.parse(await readFile(path.join(artifact, 'release.json'), 'utf8'));
    const both = new Set([...previous.files, ...candidate.files].map(file => file.name));
    const server = createServer(async (request, response) => {
        const name = new URL(request.url, 'http://localhost').pathname.slice(1) || 'index.html';
        if (offline) return response.destroy();
        if (!both.has(name)) return response.writeHead(404).end();
        try {
            const data = await readFile(path.join(served, name));
            response.writeHead(200, { 'Content-Type': mime[path.extname(name)] ?? 'application/octet-stream',
                'Cache-Control': 'no-store' }).end(data);
        } catch (_) { response.writeHead(404).end(); }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const workerOrigin = 'http://127.0.0.1:' + server.address().port;
    try {
        await send('Fetch.disable');
        await send('Network.setBlockedURLs', { urls: ['https://*'] });
        await send('Network.setBypassServiceWorker', { bypass: false });
        await send('Page.navigate', { url: workerOrigin + '/' });
        await waitFor("location.origin === " + JSON.stringify(workerOrigin) + " && document.readyState === 'complete'",
            'The baseline shell did not start');
        const shellCache = id => `caches.keys().then(keys => keys.some(key => key.endsWith(${JSON.stringify(':' + id)})))`;
        await waitFor(shellCache(previous.buildId), 'The existing worker did not cache its shell');
        await waitFor("navigator.serviceWorker.getRegistration().then(registration => registration?.active?.state === 'activated')",
            'The existing worker did not activate');
        await send('Page.reload');
        await waitFor("navigator.serviceWorker.controller?.state === 'activated'", 'The existing worker did not control a reload');
        served = artifact;
        await evaluate("navigator.serviceWorker.ready.then(registration => registration.update()).then(() => true)");
        await waitFor("navigator.serviceWorker.ready.then(registration => !!registration.waiting)", 'The update did not wait for the open tab');
        assert.equal(await evaluate("!!document.querySelector('script[src=\"study-progress.js\"]')"),
            previous.files.some(file => file.name === 'study-progress.js'));
        await send('Page.navigate', { url: 'about:blank' });
        await waitFor("location.href === 'about:blank'", 'The old application tab was not closed');
        await delay(350);
        await send('Page.navigate', { url: workerOrigin + '/' });
        await waitFor(`location.origin === ${JSON.stringify(workerOrigin)} && navigator.serviceWorker.controller?.state === 'activated' &&
            !!document.querySelector('script[src="study-progress.js"]')`, 'The new worker did not control the reopened shell');
        const cacheKeys = await evaluate(`caches.keys().then(keys => keys.filter(key => key.startsWith('vocab-app:')))`);
        assert.deepEqual(cacheKeys, [`vocab-app:${workerOrigin}/:${candidate.buildId}`]);
        const cached = await evaluate("caches.open(" + JSON.stringify(cacheKeys[0]) + ").then(cache => cache.keys()).then(keys => keys.map(key => key.url))");
        assert.ok(cached.some(url => url.endsWith('/study-ui.css')) && cached.some(url => url.endsWith('/study-ui.js')));
        assert.ok(cached.some(url => url.endsWith('/study-progress.js')) && cached.some(url => url.endsWith('/study-progress.css')));
        assert.ok(!cached.some(url => url.includes(passagePath) || url.endsWith(catalogFile)));
        offline = true;
        await send('Page.reload');
        await waitFor(`location.origin === ${JSON.stringify(workerOrigin)} && !!window.StudyProgress`,
            'The installed shell did not reload without a network');
        const offlineCss = await evaluate("fetch('./study-ui.css').then(response => response.text())");
        assert.equal(offlineCss, await readFile(path.join(artifact, 'study-ui.css'), 'utf8'));
        assert.equal(await evaluate("fetch('./" + catalogFile + "').then(response => response.status)"), 503);
        await evaluate('openUnifiedHistoryFlow()');
        await waitFor(visible('#flowV2RetryLoad'), 'A disconnected catalog did not show a retry');
        offline = false;
        await click('#flowV2RetryLoad');
        await waitFor(enabled('#flowV2Start'), 'The catalog did not recover after reconnection');
        const results = await evaluate(`caches.open(${JSON.stringify(cacheKeys[0])}).then(cache => cache.delete('./study-ui.css'))
            .then(() => fetch('./study-ui.css')).then(async response => [response.status, (await response.text()).includes('保存データが不足')])`);
        assert.deepEqual(results, [503, true], 'A missing shell entry must fail closed');
        console.log('Worker update', { previous: previous.buildId, candidate: candidate.buildId, cachedFiles: cached.length });
    } finally {
        await send('Page.navigate', { url: 'about:blank' }).catch(() => {});
        await new Promise(resolve => server.close(resolve));
        await send('Network.setBlockedURLs', { urls: [] });
        await send('Network.setBypassServiceWorker', { bypass: true });
        await send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
    }
});

test('delivered history reuses the reader, deduplicates imports and isolates the library by account', async () => {
    await open(375, 812, 'light', '?learning-chronicle');
    await waitFor("currentUser?.uid === 'chronicle-fixture' && progressLoad.status === 'ready'", 'Mock account was not ready');
    await click('#studyOpenChronicle');
    await waitFor(visible('#flowV2Chronicle'), 'The delivery library did not open');
    await click('#flowV2Chronicle details summary');
    const item = { id: 'mock-chronicle-1', date: '2026-11-30', number: 1, subject: '世界史',
        period: '古代', region: '西アジア', unit: '古代国家', title: '通史の試験教材',
        body: '<b>本文は文字として表示</b>', sources: ['試験用の参照資料'],
        qa: ['hv1_test_001', 'unknown'], historyContext: { period: 'ancient', area: 'geo.china' } };
    for (const expected of ['1件の教材を取り込みました', '登録済みの教材です']) {
        await evaluate(`document.getElementById('flowV2ChronicleInput').value = ${JSON.stringify(JSON.stringify(item))}`);
        await click('#flowV2ChronicleImport button');
        await waitFor(`${node('#flowV2ChronicleStatus')}.textContent.includes(${JSON.stringify(expected)})`, 'Import status did not update');
    }
    await click('#flowV2ChronicleList button');
    await waitFor(visible('#flowV2Reading'), 'The shared reading stage did not open');
    assert.match(await content('#flowV2ReadingText'), /<b>本文は文字として表示<\/b>/);
    assert.equal(await evaluate("document.querySelector('#flowV2ReadingText b')"), null);
    await waitFor(`${node('#flowV2ReadRelated')}.textContent.includes('関連する世界史一問一答（1問）')`, 'The related ID and classification were not checked');
    assert.ok(await noOverflow());
    await click('#flowV2ReadingExit');
    await waitFor(`${node('#flowV2ChronicleList')}.textContent.includes('閲覧済み')`, 'Viewing state was not saved');
    await evaluate("learningAccount('chronicle-other')");
    await waitFor("currentUser?.uid === 'chronicle-other' && progressLoad.status === 'ready'", 'Second account was not ready');
    await click('#studyOpenChronicle');
    await waitFor(`${node('#flowV2ChronicleList')}.textContent.includes('表示できる配信教材はありません')`, 'A different account could see the library');
});

test('chronicle Sheets persist delivery once and keep received rows when the source cannot be opened', async () => {
    const chapter = { id: 'sheet-fixture', date: '2026-12-14', number: 1, subject: '世界史',
        period: '古代', region: '東アジア', unit: '秦漢', title: 'シート配信の試験', body: '本文', sources: ['合成教材'] };
    let reads = 0, status = 200;
    routes.set('mock-chronicle-sheet', () => {
        reads++;
        const rowData = [['id', 'lesson_json'], [chapter.id, JSON.stringify(chapter)]]
            .map(row => ({ values: row.map(stringValue => ({ userEnteredValue: { stringValue } })) }));
        return { status, body: { sheets: [{ properties: { sheetId: 7, title: 'chronicle_public', sheetType: 'GRID' }, data: [{ rowData }] }] } };
    });
    try {
        await open(375, 812, 'light', '?learning-chronicle');
        await waitFor("progressLoad.status === 'ready'", 'Mock account was not ready');
        await evaluate("learningAccount('chronicle-sheet-fixture')");
        await waitFor("currentUser?.uid === 'chronicle-sheet-fixture' && progressLoad.status === 'ready'", 'Sheet test account was not ready');
        await click('#studyOpenChronicle');
        await waitFor(visible('#flowV2Chronicle'), 'The delivery library did not open');
        await waitFor(`${node('#flowV2ChronicleList')}.textContent.includes('表示できる配信教材はありません')`, 'The library has not loaded');
        await click('#flowV2Chronicle details:nth-of-type(2) summary');
        await evaluate("document.getElementById('flowV2ChronicleSheetUrl').value = 'https://docs.google.com/spreadsheets/d/phase7-delivery/edit#gid=7'");
        await click('#flowV2ChronicleSheetForm button[type=submit]');
        await waitFor(`${node('#flowV2ChronicleList')}.textContent.includes('シート配信の試験') || ${node('#flowV2ChronicleSheetStatus')}.textContent.includes('保存済みの教材')`, 'The Sheet row was not imported');
        assert.match(await content('#flowV2ChronicleList'), /シート配信の試験/, await content('#flowV2ChronicleSheetStatus'));
        await click('#flowV2ChronicleSheetRefresh');
        await waitFor(`${node('#flowV2ChronicleSheetStatus')}.textContent.includes('最終取得')`, 'The Sheet refresh did not complete');
        assert.equal(await evaluate("document.querySelectorAll('#flowV2ChronicleList button').length"), 1);
        assert.equal(reads, 2);
        status = 403;
        await click('#flowV2ChronicleSheetRefresh');
        await waitFor(`${node('#flowV2ChronicleSheetStatus')}.textContent.includes('保存済みの教材')`, 'Saved material unavailable warning');
        assert.match(await content('#flowV2ChronicleList'), /シート配信の試験/);
    } finally {
        routes.delete('mock-chronicle-sheet');
    }
});

test('external stopwatch resumes without counting a pause and warns on known time overlaps', async () => {
    await open(375, 812, 'light', '?learning-timer');
    await waitFor("currentUser?.uid === 'timer-fixture' && progressLoad.status === 'ready'", 'Mock account was not ready');
    await click('#studyLogExternal');
    await click('#learningTimer summary');
    await evaluate(`window.phase7Clock = Date.parse('2026-12-14T12:00:00+09:00');
        window.phase7RealNow = Date.now;
        Date.now = () => window.phase7Clock;
        document.querySelector('#learningEntry [name=subject]').value = '数学';
        document.querySelector('#learningEntry [name=material]').value = 'タイマー試験';`);
    try {
        await click('#learningPin');
        assert.match(await content('#learningFavorite'), /数学 · タイマー試験/);
        await click('#learningTimerStart');
        await evaluate('window.phase7Clock += 40_000');
        await click('#learningTimerPause');
        await evaluate('window.phase7Clock += 120_000');
        await click('#learningTimerStart');
        await evaluate('window.phase7Clock += 25_000');
        await click('#learningTimerStop');
        assert.equal(await evaluate("document.querySelector('#learningEntry [name=minutes]').value"), '1');
        await click('#learningEntry button[type=submit]');
        await waitFor(`!${visible('#learningEntry')}`, 'The timer entry did not save');
        await click('#learningAdd');
        await evaluate(`const form = document.getElementById('learningEntry').elements;
            form.date.value = '2026-12-14';
            form.startTime.value = '12:00';
            form.minutes.value = '1';
            form.subject.value = '数学';
            form.material.value = '重複の確認';`);
        await click('#learningEntry button[type=submit]');
        assert.match(await content('#learningEntryError'), /重なる可能性があります/);
    } finally {
        await evaluate('Date.now = window.phase7RealNow');
    }
});

test('old vocabulary progress stays readable without adding it to the current deck', async () => {
    await open(375, 812, 'light', '?learning-dashboard');
    await waitFor("currentUser?.uid === 'learning-fixture' && progressLoad.status === 'ready'", 'Mock progress was not ready');
    await evaluate(`(() => {
        const prefix = 'learning-test:users/learning-fixture/progress/';
        const old = { front: '旧版の語', back: '<b>旧版の意味</b>', total: 3, correct: 2, wrong: 1 };
        sessionStorage.setItem(prefix + '旧教材', JSON.stringify({ front_旧版の語: old }));
        sessionStorage.setItem(prefix + StudyMaterials.prefix + 'fixture.1.p0', JSON.stringify({ id_1: old }));
        sessionStorage.setItem(prefix + 'history_questions', JSON.stringify({ id_1: old }));
    })()`);
    await evaluate('loadProgress()');
    await click(progress);
    const archive = '#legacyVocabularyProgress';
    await waitFor(visible(archive), 'Old progress was not available');
    await click(archive + ' > summary');
    assert.equal(await evaluate("document.querySelectorAll('#legacyVocabularyProgressList > details').length"), 1);
    await click('#legacyVocabularyProgressList summary');
    await waitFor(`${node('#legacyVocabularyProgressList')}.textContent.includes('回答 3、正解 2、誤答 1')`, 'Old counts were not shown');
    assert.equal(await evaluate("document.querySelector('#legacyVocabularyProgressList b')"), null);
    assert.equal(await evaluate("Object.keys(progress['旧教材']).length"), 1);
    await evaluate("learningAccount('different-fixture')");
    await waitFor("currentUser?.uid === 'different-fixture' && progressLoad.status === 'ready'", 'Second account did not load');
    await click(progress);
    assert.equal(await evaluate("document.getElementById('legacyVocabularyProgress').hidden"), true);
    assert.equal(await content('#legacyVocabularyProgressList'), '');
});

test('learning dashboard records external and app study, restores the outbox and isolates signed-in accounts', async () => {
    await open(402, 874, 'light', '?learning-dashboard');
    await waitFor(visible(home), 'The shared home was not available');
    await click(progress);
    await waitFor(visible('#learningAccount'), 'The dashboard did not open for a registered user');
    await waitFor(`${node('#learningSyncStatus')}.textContent.includes('同期は現在利用できません')`, 'The disabled setting was not shown');
    await click(home);
    await click('[data-study-genre="英単語・熟語"]');
    await waitFor(enabled('#beginStudyButton'), 'Vocabulary settings could not load with sync disabled');
    await click('#beginStudyButton');
    await click('#choices button');
    await waitFor(enabled('#nextButton'), 'Vocabulary did not grade with sync disabled');
    await click('#studyPage .study-toolbar button:first-child');
    await click(progress);
    await waitFor(`${node('#learningRecent')}.textContent.includes('英単語・熟語')`, 'Disabled sync did not preserve a local attempt');
    await evaluate("learningNetwork(false); dispatchEvent(new Event('offline'))");
    const write = async (days, subject, material, minutes, score, note = '') => {
        await click('#learningAdd');
        await evaluate(`(() => {
            const form = document.getElementById('learningEntry');
            const core = StudyProgressCore;
            const values = ${JSON.stringify({ subject, material, minutes, note, ...score })};
            values.date = core.dateOf(core.dayOf(Date.now()) - ${days});
            for (const [name, value] of Object.entries(values)) form.elements[name].value = value;
        })()`);
        await click('#learningEntry button[type=submit]');
        await waitFor(`!${visible('#learningEntry')}`, 'The external record did not save');
    };
    await write(0, '数学', '青チャート・数列', 45, { offered: 15, answered: 12, correct: 10 });
    await write(0, '世界史', '授業プリント・宋', 20, null, '<img src=x onerror=alert(1)>');
    await write(1, '英語', '英文解釈・第3章', 35, { offered: 10, answered: 10, correct: 8 });
    await write(2, '世界史', '世界史探究・復習', 30, { offered: 12, answered: 10, correct: 7 });

    await click('#learningAdd');
    await click('#learningReuse');
    assert.equal(await evaluate("document.querySelector('#learningEntry [name=subject]').value"), '世界史');
    await click('#learningCancel');
    await click('#learningGoalEditor summary');
    await evaluate(`(() => {
        const form = document.getElementById('learningGoalForm');
        const fields = form.elements;
        fields.daily.value = '90'; fields.weekly.value = '420';
        form.requestSubmit();
    })()`);
    await evaluate(`(() => {
        const fields = document.getElementById('learningSubjectGoal').elements;
        fields.subject.value = '世界史'; fields.minutes.value = '120';
    })()`);
    await click('#learningSubjectGoal button[type=submit]');
    await click('#learningGoalEditor summary');
    assert.match(await content('#learningTotals'), /65(?:\.\d)?分/);
    assert.match(await content('#learningGoalList'), /残り 25分/);
    assert.match(await content('#learningSyncStatus'), /オフライン/);
    assert.ok(await noOverflow());
    await evaluate('window.scrollTo(0, 0)');
    await screenshot('study-progress-overview-402-light');

    await click('[data-learning-tab=analysis]');
    await evaluate("document.getElementById('learningPeriod').value='90'; document.getElementById('learningPeriod').dispatchEvent(new Event('change')); document.getElementById('learningScoreGroup').value='materials'; document.getElementById('learningScoreGroup').dispatchEvent(new Event('change'))");
    assert.match(await content('#learningBreakdown'), /科目別/);
    assert.match(await content('#learningScores'), /83%/);
    assert.doesNotMatch(await content('#learningScores'), /授業プリント・宋/);
    await click('#learningExport summary');
    await click('[data-format=text]');
    const report = await evaluate("document.getElementById('learningExportText').value");
    assert.match(report, /日本時間/);
    assert.match(report, /青チャート/);
    assert.doesNotMatch(report, /onerror/);
    await click('#learningExport summary');
    await evaluate("document.getElementById('learningStep').value='week'; document.getElementById('learningStep').dispatchEvent(new Event('change')); window.scrollTo(0, 0)");
    await screenshot('study-progress-analysis-402-light');

    await click('[data-learning-tab=records]');
    assert.equal(await evaluate("document.querySelector('#learningRecordList img')"), null);
    const edited = await evaluate("[...document.querySelectorAll('#learningRecordList > li')].findIndex(li => li.textContent.includes('授業プリント')) + 1");
    await click(`#learningRecordList li:nth-child(${edited}) button:first-child`);
    await evaluate("const fields = document.getElementById('learningEntry').elements; fields.minutes.value='25'; fields.note.value='授業ノートと関連する問題を復習。'");
    await click('#learningEntry button[type=submit]');
    assert.match(await content('#learningRecordList'), /25分/);
    await evaluate('window.confirm = () => true');
    const removable = await evaluate("[...document.querySelectorAll('#learningRecordList > li')].findIndex(li => li.textContent.includes('英文解釈')) + 1");
    await click(`#learningRecordList li:nth-child(${removable}) button:nth-child(2)`);
    assert.doesNotMatch(await content('#learningRecordList'), /英文解釈/);

    await open(375, 812, 'dark', '?learning-dashboard');
    await click(progress);
    await waitFor(`${node('#learningSyncStatus')}.textContent.includes('未同期')`, 'Pending records did not survive a reload');
    assert.ok(await noOverflow());
    await evaluate("learningNetwork(true); dispatchEvent(new Event('online'))");
    await waitFor(`${node('#learningSyncStatus')}.textContent.includes('同期できます')`, 'Pending records did not synchronize');
    await click('[data-learning-tab=records]');
    assert.match(await content('#learningRecordList'), /25分/);
    assert.doesNotMatch(await content('#learningRecordList'), /英文解釈/);

    await click(home);
    await click('[data-study-genre="英単語・熟語"]');
    await waitFor(enabled('#beginStudyButton'), 'Vocabulary settings did not load');
    await click('#beginStudyButton');
    await click('#choices button');
    await click('#studyPage .study-toolbar button:first-child');
    await click(progress);
    await waitFor(`${node('#learningRecordList')}.textContent.includes('英単語・熟語')`, 'The interrupted vocabulary session was not recorded');
    assert.match(await content('#learningRecordList'), /解答 1問/);
    assert.ok(await noOverflow());
    await evaluate('window.scrollTo(0, 0)');
    await screenshot('study-progress-records-375-dark');

    await click(home);
    await click('[data-study-genre=history_questions]');
    await waitFor(enabled('#beginStudyButton'), 'One-question settings did not load');
    await click('#beginStudyButton');
    await waitFor(enabled('#historyChoices button'), 'One-question practice did not open');
    await click('#historyChoices button');
    await click('#historyQuiz .study-toolbar button:first-child');
    await click(progress);
    await waitFor(`${node('#learningRecordList')}.textContent.includes('世界史一問一答')`, 'One-question practice was not recorded');

    await openFlow();
    await click(course);
    await waitFor(enabled('#flowV2Start'), 'The flow settings did not load');
    await selectSetting('unit', '');
    await selectSetting('mode', 'normal');
    await selectSetting('count', '1');
    await selectSetting('format', 'contemporary');
    await click('#flowV2Start');
    await waitFor(enabled('#flowV2FChoices button'), 'Legacy practice did not open');
    await click('#flowV2FChoices button');
    await click('#flowV2FNext');
    await click(progress);
    await waitFor(`${node('#learningRecordList')}.textContent.includes('同時代判定')`, 'Legacy practice was not recorded');

    await openFlow();
    await click(course);
    await waitFor(enabled('#flowV2Start'), 'The flow settings did not reopen');
    await filterMing();
    await click('#flowV2Start');
    await waitFor(visible(blank('old_capital')), 'The mixed passage did not open');
    await selectBlank('old_capital');
    await click(dataChoice('南京'));
    await selectBlank('capital');
    await click(dataChoice('北京'));
    await selectBlank('commander');
    await typeAnswer('鄭和');
    await selectBlank('policy_summary');
    await click('#flowV2Options button[data-choice]');
    await click('#flowV2Submit');
    await click('#flowV2Next');
    await click(progress);
    await waitFor(`${node('#learningRecordList')}.textContent.includes('空欄 出題 4／解答 4')`, 'Long passage outcomes were not recorded separately');

    await open(1280, 900, 'dark', '?learning-dashboard');
    await evaluate("learningNetwork(true)");
    await click(progress);
    await waitFor(`${node('#learningRecent')}.textContent.includes('授業プリント')`, 'Synced entries did not load');
    await click('[data-learning-tab=analysis]');
    assert.ok(await noOverflow());
    await evaluate('window.scrollTo(0, 0)');
    await screenshot('study-progress-analysis-1280-dark');

    await evaluate("learningAccount('different-fixture')");
    await waitFor(visible(home), 'Account switch did not return to study home');
    await click(progress);
    await waitFor(`${node('#learningRecent')}.textContent.includes('学習記録はありません')`, 'The other account saw previous records');
    assert.doesNotMatch(await content('#learningTotals'), /70分/);
});

test('small dark screen keeps the study palette, usage and account boundaries', async () => {
    await open(320, 640, 'dark', '?learning-dashboard');
    await click(home);
    await waitFor(visible('[data-study-genre="英単語・熟語"]'), 'Missing deck');
    assert.ok(await noOverflow());
    await screenshot('top-dark-320');
    await click('[data-study-genre="英単語・熟語"]');
    await waitFor(enabled('#beginStudyButton'), 'Missing settings');
    assert.ok(await noOverflow());
    await screenshot('settings-dark-320');
    await click('#beginStudyButton');
    await waitFor(visible('#choices button'), 'Missing choices');
    assert.equal(await evaluate("getComputedStyle(document.querySelector('#choices button')).backgroundColor"), 'rgb(85, 85, 85)');
    assert.ok(await noOverflow());
    await screenshot('quiz-dark-320');
    await click('#choices button');
    await click('#studyPage .study-toolbar button:first-child');
    await evaluate("dispatchEvent(new Event('blur'));dispatchEvent(new Event('focus'))");
    await click(progress);
    await waitFor(`${node('#learningUsage')}.textContent.includes('無操作')`, 'No foreground usage recorded');
    assert.ok(await noOverflow());
    await screenshot('progress-dark-320');
    await evaluate("learningAccount(null)");
    assert.equal(await content('#learningUsage'), '');
});

async function resizeQuiz(width, height) {
    mobile = width < 1000;
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
    await send('Emulation.setTouchEmulationEnabled', { enabled: mobile });
    await waitFor(`innerWidth === ${width} && innerHeight === ${height} &&
        document.querySelector('#studyQuiz').clientHeight === ${height}`, 'Quiz viewport did not settle');
}

for (const [color, format] of [['light', 'frontToBack'], ['dark', 'backToFront']]) {
    test('ordinary quiz rotation preserves layout, answers and study time: ' + format, async () => {
        await open(402, 874, color, '?learning-rotation');
        const genre = '[data-study-genre="英単語・熟語"]';
        await waitFor(visible(genre), 'Missing vocabulary');
        await click(genre);
        await waitFor(enabled('#beginStudyButton'), 'Missing settings');
        await click('[data-setting=activity][data-value=quiz]');
        await click('[data-setting=format][data-value=' + format + ']');
        await click('#beginStudyButton');
        await waitFor(visible('#choices button'), 'Missing choices');
        const state = () => evaluate(`[currentIndex, sessionAnswered, sessionCorrect,
            ...['question','sessionProgress','sessionAccuracy','result'].map(id => document.getElementById(id).textContent),
            document.querySelector('#nextButton').disabled,
            ...Array.from(document.querySelectorAll('#choices button'), b => [b.textContent, b.className, b.disabled])]`);
        const draft = () => evaluate(`Object.keys(localStorage)
            .filter(key => key.startsWith(StudyProgressStorage.base + 'rotation-fixture:draft:'))
            .flatMap(key => JSON.parse(localStorage.getItem(key)).rows)`);
        const [initial] = await draft();
        const check = async (width, height, expected, split = true) => {
            await resizeQuiz(width, height);
            assert.deepEqual(await state(), expected);
            assert.ok(await noOverflow());
            const layout = await evaluate(`(() => {
                const quiz = document.querySelector('#studyQuiz');
                const [bar, left, right] = quiz.children;
                const choices = quiz.querySelector('#choices');
                const rect = el => el.getBoundingClientRect();
                const [a, b, c, d] = Array.from(choices.children, rect);
                const next = rect(quiz.querySelector('#nextButton'));
                return {
                    split: rect(left).right === rect(right).left && Math.abs(rect(left).width - rect(right).width) <= 1 &&
                        rect(left).top === rect(right).top &&
                        rect(bar).left === rect(left).left && rect(bar).right === rect(right).right,
                    stacked: rect(left).bottom === rect(right).top,
                    grid: a.top === b.top && c.top === d.top && a.left === c.left && b.left === d.left &&
                        a.right <= b.left && a.bottom <= c.top,
                    fits: [left, choices, right].every(el => el.scrollHeight <= el.clientHeight + 1 &&
                        el.scrollWidth <= el.clientWidth + 1) && d.bottom <= next.top && next.bottom <= innerHeight
                };
            })()`);
            assert.deepEqual(layout, { split, stacked: !split, grid: true, fits: true }, width + 'x' + height);
        };
        const before = await state();
        for (const [w, h, split] of [[402, 874, false], [874, 402, true], [1280, 720, false],
            [667, 375, true], [568, 320, true]]) {
            await check(w, h, before, split);
            await screenshot('quiz-' + color + '-' + w);
        }
        await check(402, 874, before, false);
        await check(568, 320, before);
        const answer = await evaluate("studySettings.format === 'frontToBack' ? currentWord.back : currentWord.front");
        assert.equal(await evaluate('studySettings.format'), format);
        const index = await evaluate(`Array.from(document.querySelectorAll('#choices button'))
            .findIndex(b => b.textContent === ${JSON.stringify(answer)})`);
        assert.ok(index >= 0);
        await click('#choices button:nth-child(' + (index + 1) + ')');
        await waitFor(enabled('#nextButton'), 'Answer was not saved');
        const graded = await state();
        assert.match(await content('#sessionAccuracy'), /100%/);
        await check(402, 874, graded, false);
        for (const [w, h] of [[874, 402], [874, 300], [568, 320]]) await check(w, h, graded);
        await screenshot('quiz-graded-' + color);
        const rows = await draft();
        assert.equal(rows.length, 1);
        const [row] = rows;
        assert.deepEqual([row.sessionId, row.offered, row.answered, row.correct], [initial.sessionId, 1, 1, 1]);
        assert.ok(row.activeMs > 0 && Math.abs(row.activeMs - (row.endedAt - initial.startedAt)) < 100);

        assert.ok(await evaluate(`(() => {
            const left = document.querySelector('#studyQuiz .study-scroll');
            const choices = document.querySelector('#choices');
            document.querySelector('#question').textContent = '長い問題文'.repeat(80);
            document.querySelector('#result').textContent = '解説'.repeat(100);
            choices.lastElementChild.textContent = 'longword'.repeat(50);
            left.scrollTop = left.scrollHeight;
            if (!left.scrollTop || choices.scrollTop) return false;
            const at = left.scrollTop;
            choices.scrollTop = choices.scrollHeight;
            const reached = (pane, content) => pane.scrollWidth <= pane.clientWidth &&
                content.scrollHeight <= content.clientHeight + 1 &&
                content.getBoundingClientRect().bottom <= pane.getBoundingClientRect().bottom + 1;
            return choices.scrollTop > 0 && left.scrollTop === at &&
                reached(left, document.querySelector('#result')) && reached(choices, choices.lastElementChild);
        })()`), 'Long content must be independently reachable');
        await click('#nextButton');
        await waitFor('currentIndex === 1', 'Next question was inaccessible');
        await click('#studyQuiz .study-toolbar button:first-child');
    });
}
