// Test-only prototype of a same-origin history gateway. This is not packaged in any web build.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { initializeApp, deleteApp } from 'firebase/app';
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth } from 'firebase/auth';
import { collection, connectFirestoreEmulator, doc, getDocs, getFirestore, limit, query, serverTimestamp, setDoc } from 'firebase/firestore';

const projectId = 'demo-vocab-app-security';
if (process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:18080' ||
    process.env.FIREBASE_AUTH_EMULATOR_HOST !== '127.0.0.1:19099' ||
    (process.env.GCLOUD_PROJECT && process.env.GCLOUD_PROJECT !== projectId)) {
    throw new Error('Approved loopback-only demo emulators are required.');
}

function tlsFixture() {
    // Only newly generated fixture material is read. Remove it before opening the loopback listener.
    const fixture = mkdtempSync(join(tmpdir(), 'c4-loopback-tls-'));
    const keyPath = join(fixture, 'key.pem');
    const certPath = join(fixture, 'cert.pem');
    try {
        execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
            '-subj', '/CN=c4-loopback-test', '-addext', 'subjectAltName=IP:127.0.0.1',
            '-keyout', keyPath, '-out', certPath], { stdio: 'ignore' });
        return { key: readFileSync(keyPath), cert: readFileSync(certPath) };
    } finally {
        rmSync(fixture, { recursive: true, force: true });
    }
}

const csp = "default-src 'none'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'";
const cookieId = '__Host-c4-owner';

function equalCookie(value, expected) {
    if (!/^[a-f0-9]{64}$/.test(value || '')) return false;
    return timingSafeEqual(Buffer.from(value, 'hex'), Buffer.from(expected, 'hex'));
}

async function emulatorSession(name) {
    const app = initializeApp({ projectId, apiKey: 'demo-api-key' }, name);
    const auth = getAuth(app);
    const db = getFirestore(app);
    connectAuthEmulator(auth, 'http://127.0.0.1:19099', { disableWarnings: true });
    connectFirestoreEmulator(db, '127.0.0.1', 18080);
    const { user } = await createUserWithEmailAndPassword(auth, randomUUID() + '@example.test', 'fixture-only-emulator');
    const uid = user.uid;
    await setDoc(doc(db, 'users', uid, 'historyFlowControl', 'state'), { generation: 0, resetting: false });
    return { app, db, uid };
}

function fixtureAttempt() {
    return { attemptId: randomUUID(), schemaVersion: 1, generation: 0, passageId: 'test_passage', revision: 1,
        unitId: 'test_unit', patternId: 'test_pattern', difficulty: 'basic', mode: 'normal', hintUsed: false,
        correctCount: 1, totalSlots: 2, perfect: false,
        slots: 'blankA:concept/term:text:basic:c1:h0:k;blankB:concept/term:text:basic:c0:h0:k' };
}

test('trusted HTTPS, owner session, CSRF, unchanged Firestore Rules and a closed route surface', async t => {
    const owner = await emulatorSession('boundary-owner');
    t.after(() => deleteApp(owner.app));
    const other = await emulatorSession('boundary-other');
    t.after(() => deleteApp(other.app));
    const tls = tlsFixture();
    const opaque = randomBytes(32).toString('hex');
    const path = collection(owner.db, 'users', owner.uid, 'historyFlowAttempts');
    const server = createServer(tls, async (req, res) => {
        res.setHeader('Content-Security-Policy', csp);
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('Vary', 'Cookie');
        const send = (status, value = null) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
        const candidates = (req.headers.cookie || '').split(';').map(item => item.trim())
            .filter(item => item.startsWith(cookieId + '='));
        if (candidates.length !== 1 || !equalCookie(candidates[0].slice(cookieId.length + 1), opaque)) {
            req.resume();
            return send(401);
        }
        if (req.url !== '/__c4/attempts') {
            req.resume();
            return send(404);
        }
        try {
            if (req.method === 'GET') return send(200, (await getDocs(query(path, limit(90)))).size);
            if (req.method !== 'POST') { req.resume(); return send(405); }
            if (req.headers.origin !== origin) { req.resume(); return send(403); }
            if (req.headers['content-type'] !== 'application/json') { req.resume(); return send(415); }
            const chunks = [];
            let bytes = 0;
            for await (const chunk of req) {
                bytes += chunk.length;
                if (bytes > 24 * 1024) return send(413);
                chunks.push(chunk);
            }
            const body = JSON.parse(Buffer.concat(chunks));
            if (typeof body?.attemptId !== 'string' || !/^[0-9a-f-]{36}$/.test(body.attemptId)) return send(400);
            // The verified session selects the user and the server selects the only collection.
            await setDoc(doc(path, body.attemptId), { ...body, createdAt: serverTimestamp() });
            return send(201);
        } catch (error) {
            return send(error.code === 'permission-denied' ? 403 : 400);
        }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));
    const origin = 'https://127.0.0.1:' + server.address().port;
    const authenticated = { Cookie: cookieId + '=' + opaque };
    function call(path, { method = 'GET', headers = {}, body } = {}) {
        return new Promise((resolve, reject) => {
            const req = request(origin + path, { method, headers, ca: tls.cert, agent: false }, res => {
                let content = '';
                const secure = res.socket.authorized;
                res.setEncoding('utf8');
                res.on('data', chunk => { content += chunk; });
                res.on('end', () => resolve({ status: res.statusCode, headers: res.headers,
                    secure, data: JSON.parse(content) }));
            });
            req.on('error', reject);
            req.end(body && JSON.stringify(body));
        });
    }
    const post = (body, from = origin) => call('/__c4/attempts', { method: 'POST', body,
        headers: { ...authenticated, Origin: from, 'Content-Type': 'application/json' } });
    const unknown = await call('/__c4/attempts');
    assert.equal(unknown.status, 401);
    assert.equal(unknown.secure, true);
    assert.equal(unknown.headers['content-security-policy'], csp);
    assert.equal(unknown.headers['cache-control'], 'private, no-store');
    assert.equal(unknown.headers['access-control-allow-origin'], undefined);
    assert.equal((await call('/__c4/attempts', { headers: { Cookie: cookieId + '=' + '0'.repeat(64) } })).status, 401);
    assert.equal((await call('/__c4/attempts', { method: 'OPTIONS', headers: authenticated })).status, 405);
    for (const forbidden of ['/emulator/v1/projects', '/identitytoolkit.googleapis.com', '/v1/projects/demo/databases',
        '/__c4/attempts?project=production', '/__c4/attempts?uid=other']) {
        assert.equal((await call(forbidden, { headers: authenticated })).status, 404);
    }
    const valid = fixtureAttempt();
    assert.equal((await post(valid, 'https://outside.invalid')).status, 403);
    assert.equal((await post({ ...valid, uid: other.uid })).status, 403);
    assert.equal((await post({ ...valid, answer: 'raw answer' })).status, 403);
    assert.equal((await post(valid)).status, 201);
    assert.equal((await post(valid)).status, 403, 'Existing document is create-only');
    assert.equal((await call('/__c4/attempts', { headers: authenticated })).data, 1);
    assert.equal((await getDocs(query(collection(other.db, 'users', other.uid, 'historyFlowAttempts'), limit(90)))).size, 0);
});
