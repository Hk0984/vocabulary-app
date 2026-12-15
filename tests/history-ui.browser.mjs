// Optional local Chromium check: node --test tests/history-ui.browser.mjs
// Uses an isolated profile, mocked question data, and blocks all HTTP(S) page requests.
// Requires Node >=24.12 and an installed Chrome/Chromium/Edge (no npm browser package).
// Set UI_BROWSER to its executable path on other installations. Run Linux Chromium as non-root.
import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import { readFile, writeFile, mkdir, mkdtemp } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';

const root = fileURLToPath(new URL('../', import.meta.url));
let browser, socket, directory, sequence = 0;
const pending = new Map();
function send(method, params = {}) {
    const id = ++sequence;
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 15000);
        pending.set(id, { resolve, reject, timer });
        socket.send(JSON.stringify({ id, method, params }));
    });
}
async function evaluate(expression) {
    const response = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.text);
    return response.result.value;
}

before(async () => {
    await mkdir(path.join(root, 'dist'), { recursive: true });
    directory = await mkdtemp(path.join(root, 'dist/history-ui-'));
    const candidates = process.platform === 'win32' ? [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
    ] : process.platform === 'darwin' ? [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
    ] : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
    const binary = process.env.UI_BROWSER || candidates.find(candidate => existsSync(candidate));
    assert.ok(binary, 'Install Chrome/Chromium/Edge, or set UI_BROWSER to its executable path');
    browser = spawn(binary, ['--headless=new', '--hide-scrollbars', '--disable-gpu', '--disable-background-networking',
        '--disable-component-update', '--disable-sync', '--no-first-run', '--disable-extensions',
        '--remote-debugging-port=0', '--user-data-dir=' + directory + '/profile', 'about:blank'],
    { windowsHide: true, stdio: 'ignore' });
    let spawnError;
    browser.on('error', error => { spawnError = error; });
    let port;
    for (let attempt = 0; attempt < 150; attempt++) {
        if (spawnError) throw spawnError;
        try { port = (await readFile(directory + '/profile/DevToolsActivePort', 'utf8')).split('\n')[0]; break; }
        catch { await new Promise(resolve => setTimeout(resolve, 100)); }
    }
    assert.ok(port, 'Isolated browser must start');
    const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    socket = new WebSocket(pages.find(page => page.type === 'page').webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    socket.onmessage = event => {
        const message = JSON.parse(event.data), item = pending.get(message.id);
        if (!item) return;
        pending.delete(message.id); clearTimeout(item.timer);
        if (message.error) item.reject(new Error(message.error.message)); else item.resolve(message.result);
    };
    await send('Page.enable');
    await send('Network.enable');
    await send('Network.setBlockedURLs', { urls: ['http://*', 'https://*'] });
    console.log('Local screenshots: ' + directory);
});

after(async () => {
    if (socket?.readyState === WebSocket.OPEN) {
        await send('Browser.close').catch(() => {});
        socket.close();
    }
    if (browser && browser.exitCode === null) browser.kill();
});

const html = await readFile(path.join(root, 'index.html'), 'utf8');
const css = await readFile(path.join(root, 'style.css'), 'utf8');
const studyCss = await readFile(path.join(root, 'study-ui.css'), 'utf8');
const studyCode = await readFile(path.join(root, 'study-ui.js'), 'utf8');
const historyCode = await readFile(path.join(root, 'history_questions.js'), 'utf8');
const classificationCode = await readFile(path.join(root, 'history-classification.js'), 'utf8');
const regionData = JSON.parse(await readFile(path.join(root,'history-regions.json'),'utf8'));
const appCode = await readFile(path.join(root,'script.js'),'utf8');
const row = ['test', 'source', '世界史の長い問題文。'.repeat(12),
    '長い選択肢'.repeat(15), '正しい選択肢', '選択肢C', 'https://example.invalid/' + 'x'.repeat(150), '2',
    '解説は回答した後に表示します。\n' + '歴史的な背景についての長い説明。'.repeat(35)];
const fixtureCode = `
    window.HISTORY_QUESTIONS_CONFIG={spreadsheetId:'mock',sheetName:'mock',apiKey:'mock'};
    window.fetch=async()=>({ok:true,json:async()=>({values:[${JSON.stringify(['id','source_id','question','choice1','choice2','choice3','choice4','answer','explanation'])},${JSON.stringify(row)},${JSON.stringify([...row.slice(0, 8), ''])}.map((v,i)=>i===0?'second':v)]})});
    Math.random=()=>0.999;
`;
async function loadFixture(width, height) {
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    const fixture = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
        .replace(/<link\b[^>]*>/gi, '')
        .replace('</head>', '<style id="fixtureCss">' + css + studyCss + '</style></head>')
        .replace('</body>', '<script>const originalAdd=document.addEventListener.bind(document);document.addEventListener=(name,...args)=>{if(name!=="DOMContentLoaded")originalAdd(name,...args);};' +
            classificationCode + 'HistoryClassification.setRegions('+JSON.stringify(regionData)+');' + studyCode + historyCode + appCode + fixtureCode +
            'document.addEventListener=originalAdd;currentUser={uid:"mock",isAnonymous:true};</script></body>');
    const { frameId } = await send('Page.navigate', { url: 'about:blank' });
    await send('Page.setDocumentContent', { frameId, html: fixture });
    for (let i = 0; i < 100; i++) {
        if (await evaluate('typeof startHistoryQuiz === "function"')) return;
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('Fixture did not initialize');
}
const dockMetrics = () => evaluate(`(() => {
    const next = document.getElementById('historyNext').getBoundingClientRect();
    const content = document.querySelector('#historyQuiz .study-scroll').getBoundingClientRect();
    const dock = document.querySelector('#historyQuiz .study-dock').getBoundingClientRect();
    const choices = [...document.querySelectorAll('#historyChoices button')].map(button => button.getBoundingClientRect());
    return { bottom: next.bottom, dock: dock.top, contentHeight: content.height,
        twoByTwo: choices.length === 4 && choices[0].top === choices[1].top && choices[2].top === choices[3].top &&
            choices[2].top > choices[0].top && choices.every(box => box.height >= 44 && box.right <= innerWidth),
        fits: next.top >= dock.top && next.bottom <= innerHeight && document.documentElement.scrollWidth <= innerWidth };
})()`);

for (const [width, height] of [[375, 680], [402, 874], [1280, 900]]) {
    test(`shared stage and scrollable long feedback at ${width}px`, async () => {
        await loadFixture(width, height);
        await evaluate('openHistorySettings()');
        assert.equal(await evaluate('document.getElementById("settingsPage").style.display'), '');
        assert.equal(await evaluate('document.getElementById("vocabularyRange").hidden'), true);
        assert.equal(await evaluate('document.documentElement.scrollWidth > innerWidth'), false);
        await evaluate(`document.querySelector("#studyAdvanced summary").click();document.querySelector('[name=historyScope][value=areas]').click();
            document.querySelector('#historyFilterOptions input[value="geo.france"]').click()`);
        assert.equal(await evaluate(`document.querySelector('#historyFilterOptions input[value="geo.normandy"]').checked`), true);
        await evaluate(`document.querySelector('#historyFilterOptions input[value="geo.normandy"]').click()`);
        assert.equal(await evaluate(`document.querySelector('#historyFilterOptions input[value="geo.france"]').indeterminate`), true);
        await evaluate(`document.querySelector('[name=historyScope][value=all]').click(); beginStudy()`);
        const layout = await dockMetrics();
        assert.ok(layout.fits && layout.twoByTwo && layout.contentHeight > 100, JSON.stringify(layout));
        assert.equal(await evaluate('document.getElementById("historyNext").disabled'), true);
        assert.equal(await evaluate('document.getElementById("historyExplanation").hidden'), true);

        await evaluate(`document.querySelectorAll('#historyChoices button')[0].click()`);
        assert.equal(await evaluate('document.getElementById("historyAccuracy").textContent'), '正答率 0%');
        assert.equal(await evaluate('document.getElementById("historyExplanation").hidden'), false);
        assert.deepEqual(await dockMetrics(), layout);
        assert.ok(await evaluate(`(() => {
            const area = document.querySelector('#historyQuiz .study-scroll');
            return area.scrollHeight > area.clientHeight && area.contains(document.getElementById('historyExplanation'));
        })()`));
        const screenshot = await send('Page.captureScreenshot', { captureBeyondViewport: false });
        await writeFile(path.join(directory, `history-long-${width}.png`), Buffer.from(screenshot.data, 'base64'));
        await evaluate('nextHistoryQuestion()');
        assert.equal(await evaluate('document.getElementById("historyExplanation").hidden'), true);
        await evaluate(`document.querySelectorAll('#historyChoices button')[1].click()`);
        assert.equal(await evaluate('document.getElementById("historyAccuracy").textContent'), '正答率 50%');
        assert.equal(await evaluate('document.getElementById("historyExplanation").hidden'), true);
        await evaluate('nextHistoryQuestion()');
        assert.equal(await evaluate('document.getElementById("historyQuiz").style.display'), 'none');
        assert.match(await evaluate('document.getElementById("historySummary").textContent'), /1 \/ 2 問正解/);
    });
}
