// Run with npm run test:history:browser. Real browser, Auth and Firestore emulators.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { buildIphonePreview } from '../scripts/build-iphone-preview.mjs';

if (process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:18080' ||
    process.env.FIREBASE_AUTH_EMULATOR_HOST !== '127.0.0.1:19099') throw Error('Loopback demo emulators required');

const mime = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.json': 'application/json',
    '.png': 'image/png', '.webmanifest': 'application/manifest+json' };

test('demo preview grades, preserves an unsent result across reload, analyzes weakness and erases long-form history', { timeout: 65000 }, async t => {
    const directory = await mkdtemp(path.join(tmpdir(), 'c4-demo-browser-'));
    const artifact = path.join(directory, 'web');
    const build = await buildIphonePreview(artifact, null, { emulatorPreview: true });
    const files = new Set(build.files);
    const server = createServer(async (req, res) => {
        const name = req.url === '/' ? 'index.html' : new URL(req.url, 'http://127.0.0.1').pathname.slice(1);
        if (req.method !== 'GET' || !files.has(name)) { res.writeHead(404).end(); return; }
        const contents = await readFile(path.join(artifact, name));
        res.writeHead(200, { 'Content-Type': mime[path.extname(name)] || 'application/octet-stream' }).end(contents);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port;
    const chrome = spawn(process.env.UI_BROWSER || '/usr/bin/chromium', ['--headless=new', '--disable-background-networking',
        '--remote-debugging-port=0', '--user-data-dir=' + path.join(directory, 'profile'), 'about:blank'],
    { stdio: 'ignore' });
    const chromeDone = once(chrome, 'exit');
    let socket;
    t.after(async () => {
        socket?.close();
        chrome.kill();
        await chromeDone.catch(() => {});
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });
    let port;
    for (let i = 0; i < 60 && !port; i++) {
        try { port = (await readFile(path.join(directory, 'profile/DevToolsActivePort'), 'utf8')).split('\n')[0]; }
        catch (_) { await delay(100); }
    }
    assert.ok(port, 'Chromium did not start');
    const tabs = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
    socket = new WebSocket(tabs.find(item => item.type === 'page').webSocketDebuggerUrl);
    await once(socket, 'open');
    let sequence = 0;
    const pending = new Map(), extraneous = new Map(), blocked = new Set();
    socket.addEventListener('message', event => {
        const packet = JSON.parse(event.data);
        if (packet.method === 'Network.requestWillBeSent') {
            const url = new URL(packet.params.request.url);
            if (['http:', 'https:'].includes(url.protocol) &&
                ![base, 'http://127.0.0.1:18080', 'http://127.0.0.1:19099'].includes(url.origin)) {
                extraneous.set(packet.params.requestId, url.origin + url.pathname);
            }
        }
        if (packet.method === 'Network.loadingFailed' && (packet.params.blockedReason ||
            packet.params.errorText === 'net::ERR_BLOCKED_BY_CLIENT')) {
            blocked.add(packet.params.requestId);
        }
        const done = pending.get(packet.id);
        if (done) done(packet);
    });
    function command(method, params = {}) {
        const id = ++sequence;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => { pending.delete(id); reject(Error(method + ' timed out')); }, 12000);
            pending.set(id, data => {
                pending.delete(id);
                clearTimeout(timer);
                if (data.error) reject(Error(data.error.message)); else resolve(data.result);
            });
            socket.send(JSON.stringify({ id, method, params }));
        });
    }
    async function check(expression) {
        const reply = await command('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
        if (reply.exceptionDetails) throw Error(reply.exceptionDetails.exception?.description || reply.exceptionDetails.text);
        return reply.result.value;
    }
    const dom = id => 'document.getElementById(' + JSON.stringify(id) + ')';
    const click = id => check(dom(id) + '.click()');
    const text = id => dom(id) + '.textContent';
    async function wait(condition, label, ms = 6500) {
        const end = Date.now() + ms;
        while (Date.now() < end) {
            if (await check(condition)) return;
            await delay(80);
        }
        assert.fail(label);
    }
    async function input(id, value) {
        await check(dom(id) + '.value=' + JSON.stringify(value) + ';' +
            dom(id) + ".dispatchEvent(new Event('input', {bubbles:true}))");
    }
    async function openFlow() {
        await wait("document.readyState==='complete' && !!window.HistoryFlowDemo", 'Demo bootstrap did not initialize');
        await check("document.querySelector('[onclick=\"openHistoryFlow()\"]').click()");
        await click('flowV2Open');
        await wait('!' + dom('flowV2Demo') + '.hidden && !' + dom('flowV2Settings') + '.hidden', 'Settings did not load');
        await check(dom('flowV2Demo') + '.open=true');
    }

    await command('Network.enable');
    await command('Network.setBlockedURLs', { urls: ['https://*'] });
    await command('Page.enable');
    await command('Emulation.setDeviceMetricsOverride', { width: 402, height: 874, deviceScaleFactor: 1, mobile: true });
    await command('Page.navigate', { url: base });
    await openFlow();
    await input('flowV2DemoEmail', 'ui-' + randomUUID() + '@example.test');
    await input('flowV2DemoPassword', 'demo-only-987654');
    await click('flowV2DemoRegister');
    await wait('!' + dom('flowV2DemoAccount') + '.hidden && !' + dom('flowV2DemoLoad') + '.disabled', 'Auth or control did not initialize');
    await check(`for(const [field,value] of [['unit','east_asia'],['format','mixed'],['count','1']]){
        let n = document.querySelector('#flowV2Settings [name="'+field+'"]');n.value=value;n.dispatchEvent(new Event('change',{bubbles:true}));
    }`);
    await click('flowV2Start');
    await wait('!' + dom('flowV2Work') + '.hidden', 'Ming exercise did not open');
    async function blank(id) { await check(`document.querySelector('[data-blank-id="${id}"]').click()`); }
    async function choose(word) { await check(`[...document.querySelectorAll('#flowV2Options button')].find(v=>v.dataset.choice===${JSON.stringify(word)}).click()`); }
    await blank('old_capital');
    await choose('南京');
    await blank('capital');
    await choose('北京');
    await blank('commander');
    await input('flowV2Input', '架空の誤答');
    const passage = JSON.parse(await readFile(path.join(artifact, 'history-flow-v2-content', 'ming_ocean_voyages.json'), 'utf8'));
    await blank('policy_summary');
    await choose(passage.blanks.find(slot => slot.id === 'policy_summary').answer);

    await command('Network.setBlockedURLs', { urls: ['https://*', 'http://127.0.0.1:18080/*'] });
    await click('flowV2Submit');
    await wait(text('flowV2ReviewTitle') + '.includes("3 / 4")', 'An offline save hid the grade');
    await wait(text('flowV2DemoStatus') + '.includes("未同期 1件")', 'The offline grade was not queued');
    assert.equal(await check(`JSON.stringify(Object.values(localStorage)).includes('架空の誤答')`), false);

    await command('Network.setBlockedURLs', { urls: ['https://*'] });
    await command('Page.reload');
    await delay(300);
    await openFlow();
    await wait('!' + dom('flowV2DemoLoad') + '.disabled', 'Demo auth did not resume');
    await wait('!' + text('flowV2DemoStatus') + '.includes("未同期")', 'Queued result did not sync after reload', 15000);
    await click('flowV2DemoLoad');
    await wait(text('flowV2DemoReport') + '.includes("完全正答 0/1")', 'Saved attempt did not reach analysis');
    await wait('!' + dom('flowV2DemoReview') + '.hidden', 'Weakness retry was not offered');
    assert.match(await check(text('flowV2DemoReport')), /判定データ不足/);
    await click('flowV2DemoReview');
    await wait('!' + dom('flowV2Work') + '.hidden', 'Long-term review did not open');
    await click('flowV2Change');
    await check('window.confirm=()=>true');
    await click('flowV2DemoReset');
    await wait(text('flowV2DemoStatus') + '.includes("消去しました")', 'Reset was not confirmed');
    await click('flowV2DemoLoad');
    await wait(text('flowV2DemoReport') + '.includes("完全正答 0/0")', 'Reset left a visible attempt');
    assert.deepEqual([...extraneous].filter(([id, url]) =>
        url !== 'https://www.google.com/images/cleardot.gif' || !blocked.has(id)).map(([, url]) => url), [],
    'Only a blocked SDK connectivity check may attempt an external origin');
    console.log('Loopback browser artifact:', build.buildId);
});
