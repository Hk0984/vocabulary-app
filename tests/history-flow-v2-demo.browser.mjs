// Run with npm run test:history:browser. Real browser, Auth and Firestore emulators.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import { createServer } from 'node:http';
import { request } from 'node:https';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { buildIphonePreview } from '../scripts/build-iphone-preview.mjs';
import { startHistoryPreview } from '../scripts/serve-history-flow-preview.mjs';

if (process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:18080' ||
    process.env.FIREBASE_AUTH_EMULATOR_HOST !== '127.0.0.1:19099') throw Error('Loopback demo emulators required');

const mime = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.json': 'application/json',
    '.png': 'image/png', '.webmanifest': 'application/manifest+json' };

function callHttps(origin, cert, route, { method = 'GET', headers = {}, value } = {}) {
    return new Promise((resolve, reject) => {
        const req = request(origin + route, { ca: cert, method, headers }, res => {
            res.resume();
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
        });
        req.on('error', reject);
        req.end(value === undefined ? undefined : JSON.stringify(value));
    });
}

async function browserRegression(t, https) {
    const directory = await mkdtemp(path.join(tmpdir(), 'c4-demo-browser-'));
    const artifact = path.join(directory, 'web');
    const build = await buildIphonePreview(artifact, null, https ? { gatewayPreview: true } : { emulatorPreview: true });
    const passphrase = randomUUID();
    let tls, base, stop;
    const chromeTls = [];
    if (https) {
        const keyPath = path.join(directory, 'fixture-key.pem'), certPath = path.join(directory, 'fixture-cert.pem');
        execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
            '-subj', '/CN=c4-loopback-test', '-addext', 'subjectAltName=IP:127.0.0.1',
            '-keyout', keyPath, '-out', certPath], { stdio: 'ignore' });
        tls = { key: await readFile(keyPath), cert: await readFile(certPath) };
        await Promise.all([rm(keyPath), rm(certPath)]);
        const spki = new X509Certificate(tls.cert).publicKey.export({ format: 'der', type: 'spki' });
        chromeTls.push('--ignore-certificate-errors-spki-list=' + createHash('sha256').update(spki).digest('base64'));
        const gateway = await startHistoryPreview({ passphrase, tls, port: 0 });
        assert.equal(gateway.buildId, build.buildId);
        base = gateway.origin;
        stop = gateway.close;
        const unauthorized = await callHttps(base, tls.cert, '/__c4/state');
        assert.equal(unauthorized.status, 401);
        assert.match(unauthorized.headers['content-security-policy'], /connect-src 'self';/);
        assert.match(unauthorized.headers['content-security-policy'], /frame-ancestors 'none'/);
        assert.equal(unauthorized.headers['cache-control'], 'private, no-store');
        assert.equal(unauthorized.headers['access-control-allow-origin'], undefined);
        for (const route of ['/emulator/v1/projects', '/identitytoolkit.googleapis.com', '/v1/projects/demo/databases',
            '/service-account.json', '/.env', '/firestore.history-demo.rules']) {
            assert.equal((await callHttps(base, tls.cert, route)).status, 404);
        }
        const proxy = { origin: 'https://preview.test-tailnet.ts.net', owner: 'owner@example.test',
            productionOrigins: ['https://hk0984.github.io'] };
        await assert.rejects(startHistoryPreview({ passphrase, proxy: { ...proxy, productionOrigins: [proxy.origin] }, port: 0 }),
            /production inventory/);
        const ingress = await startHistoryPreview({ passphrase, proxy, port: 0 });
        t.after(ingress.close);
        const wake = headers => fetch('http://127.0.0.1:' + ingress.port + '/', { headers });
        assert.equal((await wake({})).status, 403);
        assert.equal((await wake({ 'Tailscale-User-Login': 'someone@example.test' })).status, 403);
        assert.equal((await wake({ 'Tailscale-User-Login': proxy.owner })).status, 200);
    } else {
        const files = new Set(build.files);
        const server = createServer(async (req, res) => {
            const name = req.url === '/' ? 'index.html' : new URL(req.url, 'http://127.0.0.1').pathname.slice(1);
            if (req.method !== 'GET' || !files.has(name)) { res.writeHead(404).end(); return; }
            const contents = await readFile(path.join(artifact, name));
            res.writeHead(200, { 'Content-Type': mime[path.extname(name)] || 'application/octet-stream' }).end(contents);
        });
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        base = 'http://127.0.0.1:' + server.address().port;
        stop = () => new Promise(resolve => {
            server.closeAllConnections();
            server.close(resolve);
        });
    }
    t.after(stop);
    const chrome = spawn(process.env.UI_BROWSER || '/usr/bin/chromium', ['--headless=new', '--disable-background-networking',
        '--remote-debugging-port=0', '--user-data-dir=' + path.join(directory, 'profile'), ...chromeTls, 'about:blank'],
    { stdio: 'ignore' });
    const chromeDone = once(chrome, 'exit');
    let socket;
    t.after(async () => {
        socket?.close();
        chrome.kill();
        await chromeDone.catch(() => {});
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
                !(https ? [base] : [base, 'http://127.0.0.1:18080', 'http://127.0.0.1:19099']).includes(url.origin)) {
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
        await check("showPage('progressPage')");
        await wait('!' + dom('flowV2Demo') + '.hidden', 'History settings did not load');
        await check(dom('flowV2Demo') + '.open=true');
    }

    await command('Network.enable');
    if (!https) await command('Network.setBlockedURLs', { urls: ['https://*'] });
    await command('Page.enable');
    await command('Emulation.setDeviceMetricsOverride', { width: 402, height: 874, deviceScaleFactor: 1, mobile: true });
    await command('Page.navigate', { url: base });
    await openFlow();
    const originalEmail = 'ui-' + randomUUID() + '@example.test';
    if (https) {
        const login = await callHttps(base, tls.cert, '/__c4/session', { method: 'POST', value: { password: passphrase },
            headers: { Origin: 'https://outside.invalid', 'Content-Type': 'application/json' } });
        assert.equal(login.status, 403);
        await input('flowV2DemoPassword', 'wrong-test-passphrase');
        await check(dom('flowV2DemoLogin') + '.requestSubmit()');
        await wait(text('flowV2DemoStatus') + '.includes("パスフレーズ")', 'Incorrect owner phrase was not rejected');
        await input('flowV2DemoPassword', passphrase);
        await check(dom('flowV2DemoLogin') + '.requestSubmit()');
    } else {
        await input('flowV2DemoEmail', originalEmail);
        await input('flowV2DemoPassword', 'demo-only-987654');
        await click('flowV2DemoRegister');
    }
    await wait('!' + dom('flowV2DemoAccount') + '.hidden && !' + dom('flowV2DemoLoad') + '.disabled', 'Auth or control did not initialize', 15000);
    let cookie;
    if (https) {
        const { cookies } = await command('Storage.getCookies');
        const session = cookies.find(item => item.name === '__Host-c4-owner');
        assert.ok(session?.httpOnly && session.secure && session.sameSite === 'Strict' && session.expires > Date.now() / 1000);
        cookie = session.name + '=' + session.value;
        assert.equal(await check('document.cookie.includes("__Host-c4-owner")'), false);
        for (const route of ['/__c4/attempts?uid=other', '/__c4/attempts?project=production']) {
            assert.equal((await callHttps(base, tls.cert, route, { headers: { Cookie: cookie } })).status, 404);
        }
    }
    await check('openUnifiedHistoryFlow()');
    await wait('!' + dom('flowV2Settings') + '.hidden', 'Unified settings did not load');
    await check(`document.querySelector('[name=flowScope][value=unit]').checked=true;
        document.querySelector('[data-flow-list=unit] input[value=east_asia]').checked=true;
        document.querySelectorAll('#flowV2Formats input').forEach(input=>input.checked=['bank','causal','text'].includes(input.value));
        const count=document.querySelector('#flowV2Settings [name=count]');
        count.value='1';
        count.dispatchEvent(new Event('change',{bubbles:true}));`);
    await wait('!' + dom('flowV2Start') + '.disabled', 'Mixed format did not become available');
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

    await command('Network.setBlockedURLs', { urls: https ? [base + '/__c4/attempts*'] : ['https://*', 'http://127.0.0.1:18080/*'] });
    await click('flowV2Submit');
    await wait(text('flowV2ReviewTitle') + '.includes("3 / 4")', 'An offline save hid the grade');
    await wait(text('flowV2DemoStatus') + '.includes("未同期 1件")', 'The offline grade was not queued');
    assert.equal(await check(`JSON.stringify(Object.values(localStorage)).includes('架空の誤答')`), false);

    if (https) {
        // Drop the acknowledgement after the gateway has committed. The reloaded app must read the original ID.
        await command('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
            const native = window.fetch.bind(window);
            window.fetch = async (input, options) => {
                const response = await native(input, options);
                if (input === '/__c4/attempts' && options?.method === 'POST' && response.status === 201 && !window.c4LostAck) {
                    window.c4LostAck = true;
                    throw new Error('synthetic lost acknowledgement');
                }
                return response;
            };
        })()` });
    }
    await command('Network.setBlockedURLs', { urls: https ? [] : ['https://*'] });
    await command('Page.reload');
    await delay(300);
    await openFlow();
    await wait('!' + dom('flowV2DemoLoad') + '.disabled', 'Demo auth did not resume');
    await wait('!' + text('flowV2DemoStatus') + '.includes("未同期")', 'Queued result did not sync after reload', 15000);
    await click('flowV2DemoLoad');
    await wait(text('flowV2DemoReport') + '.includes("完全正答 0/1")', 'Saved attempt did not reach analysis');
    await wait('!' + dom('flowV2DemoReview') + '.hidden', 'Weakness retry was not offered');
    assert.match(await check(text('flowV2DemoReport')), /判定データ不足/);
    assert.match(await check(text('flowV2DemoReport')), /直近90日・最大90試行の取得範囲/);
    let stored;
    const post = (route, value, origin = base) => callHttps(base, tls.cert, '/__c4/' + route, { method: 'POST', value,
        headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' } });
    if (https) {
        assert.equal(await check('window.c4LostAck'), true);
        const attempts = await check("fetch('/__c4/attempts').then(response => response.json())");
        assert.equal(attempts.length, 1);
        const { createdAt, ...body } = attempts[0];
        stored = body;
        assert.ok(Number.isFinite(createdAt));
        assert.equal((await post('attempts', stored)).status, 403);
        assert.equal((await post('attempts', { ...stored, attemptId: randomUUID(), answer: 'raw' })).status, 403);
        assert.equal((await post('attempts', { ...stored, attemptId: randomUUID(), uid: 'another' })).status, 403);
        assert.equal((await post('attempts', { ...stored, attemptId: randomUUID() }, 'https://outside.invalid')).status, 403);
        assert.equal((await post('reset', undefined, 'https://outside.invalid')).status, 403);
        await wait('navigator.serviceWorker.controller !== null', 'HTTPS worker did not control the reloaded page');
        assert.equal(await check("caches.keys().then(keys => Promise.all(keys.map(async key => (await (await caches.open(key)).keys()).some(req=>req.url.includes('/__c4/'))))).then(items => items.some(Boolean))"), false);
    } else {
        await click('flowV2DemoLogout');
        await wait(dom('flowV2DemoAccount') + '.hidden', 'Original account did not log out');
        assert.equal(await check(text('flowV2DemoReport')), '');
        await input('flowV2DemoEmail', 'other-' + randomUUID() + '@example.test');
        await input('flowV2DemoPassword', 'demo-only-987654');
        await click('flowV2DemoRegister');
        await wait('!' + dom('flowV2DemoLoad') + '.disabled', 'Second account did not initialize', 10000);
        await click('flowV2DemoLoad');
        await wait(text('flowV2DemoReport') + '.includes("完全正答 0/0")', 'Second account saw the original account results');
        assert.equal(await check(dom('flowV2DemoReview') + '.hidden'), true);
        await click('flowV2DemoLogout');
        await wait(dom('flowV2DemoAccount') + '.hidden', 'Second account did not log out');
        await input('flowV2DemoEmail', originalEmail);
        await input('flowV2DemoPassword', 'demo-only-987654');
        await check(dom('flowV2DemoLogin') + '.requestSubmit()');
        await wait('!' + dom('flowV2DemoLoad') + '.disabled', 'Original account did not resume', 10000);
        await click('flowV2DemoLoad');
        await wait(text('flowV2DemoReport') + '.includes("完全正答 0/1")', 'Original history did not survive account switching');
    }
    await click('flowV2DemoReview');
    await wait('!' + dom('flowV2Work') + '.hidden', 'Long-term review did not open');
    await check("showPage('progressPage')");
    await check('window.confirm=()=>true');
    await click('flowV2DemoReset');
    await wait(text('flowV2DemoStatus') + '.includes("消去しました")', 'Reset was not confirmed');
    await click('flowV2DemoLoad');
    await wait(text('flowV2DemoReport') + '.includes("完全正答 0/0")', 'Reset left a visible attempt');
    if (https) {
        assert.equal((await post('attempts', { ...stored, attemptId: randomUUID() })).status, 403);
        await click('flowV2DemoLogout');
        await wait(dom('flowV2DemoAccount') + '.hidden', 'Owner session did not log out');
        assert.equal((await callHttps(base, tls.cert, '/__c4/state', { headers: { Cookie: cookie } })).status, 401);
    }
    assert.deepEqual([...extraneous].filter(([id, url]) =>
        https || url !== 'https://www.google.com/images/cleardot.gif' || !blocked.has(id)).map(([, url]) => url), [],
    'Only a blocked SDK connectivity check may attempt an external origin');
    console.log('Browser artifact:', build.buildId);
}

test('Loopback SDK grades, retries, analyzes weakness and erases long-form history', { timeout: 85000 },
    t => browserRegression(t, false));
test('HTTPS with the preview gateway grades, retries, analyzes weakness and erases long-form history', { timeout: 85000 },
    t => browserRegression(t, true));
