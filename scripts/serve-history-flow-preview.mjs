import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer as httpServer } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deleteApp, initializeApp } from 'firebase/app';
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth, signInWithEmailAndPassword } from 'firebase/auth';
import { collection, connectFirestoreEmulator, doc, getDocFromServer, getDocsFromServer,
    getFirestore, limit, orderBy, query, runTransaction, serverTimestamp, setDoc, where, writeBatch } from 'firebase/firestore';
import { buildIphonePreview } from './build-iphone-preview.mjs';

const projectId = 'demo-vocab-app-security';
const email = 'owner@example.test';
const originPattern = /^https:\/\/[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*\.ts\.net$/;
const attemptId = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const validAttemptId = new RegExp('^' + attemptId + '$');
const attemptRoute = new RegExp('^/__c4/attempts/(' + attemptId + ')$');
const cookieName = '__Host-c4-owner';
const sessionSeconds = 8 * 3600;
const type = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
    '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
const csp = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; " +
    "object-src 'none'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'";
const digest = value => createHash('sha256').update(value).digest();

class Refusal extends Error {
    constructor(status) { super('Preview request refused'); this.status = status; }
}

function validateProxy({ origin, owner, productionOrigins }) {
    if (!originPattern.test(origin) || !/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(owner || '') ||
        !Array.isArray(productionOrigins) || !productionOrigins.length ||
        productionOrigins.some(item => {
            try { return typeof item !== 'string' || new URL(item).origin !== item || !item.startsWith('https://'); }
            catch (_) { return true; }
        }) || productionOrigins.includes(origin)) {
        throw new Error('The HTTPS origin and tailnet owner must be verified against the production inventory.');
    }
}

function requireDemoEmulators() {
    if (process.env.FIREBASE_AUTH_EMULATOR_HOST !== '127.0.0.1:19099' ||
        process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:18080' ||
        (process.env.GCLOUD_PROJECT && process.env.GCLOUD_PROJECT !== projectId)) {
        throw new Error('The dedicated loopback demo emulators are required.');
    }
}

async function ownerStore(app, passphrase) {
    const auth = getAuth(app);
    const db = getFirestore(app);
    connectAuthEmulator(auth, 'http://127.0.0.1:19099', { disableWarnings: true });
    connectFirestoreEmulator(db, '127.0.0.1', 18080);
    const password = digest('history-flow-demo-owner:' + passphrase).toString('hex');
    let owner;
    try { owner = (await signInWithEmailAndPassword(auth, email, password)).user; }
    catch (error) {
        if (!['auth/user-not-found', 'auth/invalid-credential', 'auth/invalid-login-credentials'].includes(error.code)) throw error;
        owner = (await createUserWithEmailAndPassword(auth, email, password)).user;
    }
    const control = doc(db, 'users', owner.uid, 'historyFlowControl', 'state');
    const attempts = collection(db, 'users', owner.uid, 'historyFlowAttempts');
    const data = snapshot => {
        const value = snapshot.data();
        return value ? { ...value, createdAt: value.createdAt.toMillis() } : null;
    };
    async function state() {
        const latest = await getDocFromServer(control);
        if (latest.exists()) return latest.data();
        return runTransaction(db, async tx => {
            const prior = await tx.get(control);
            if (prior.exists()) return prior.data();
            const next = { generation: 0, resetting: false };
            tx.set(control, next);
            return next;
        });
    }

    async function erase() {
        const started = await runTransaction(db, async tx => {
            const last = (await tx.get(control)).data();
            if (last.resetting) return last;
            const next = { generation: last.generation + 1, resetting: true };
            tx.set(control, next);
            return next;
        });
        for (;;) {
            const page = await getDocsFromServer(query(attempts, limit(20)));
            if (page.empty) break;
            const batch = writeBatch(db);
            for (const item of page.docs) batch.delete(item.ref);
            await batch.commit();
        }
        await runTransaction(db, async tx => {
            const last = (await tx.get(control)).data();
            if (last.generation !== started.generation) throw new Refusal(409);
            if (last.resetting) tx.set(control, { generation: started.generation, resetting: false });
        });
    }

    await state();
    return {
        identity: { uid: owner.uid, email },
        state,
        read: async id => data(await getDocFromServer(doc(attempts, id))),
        create: attempt => setDoc(doc(attempts, attempt.attemptId), { ...attempt, createdAt: serverTimestamp() }),
        async list() {
            const current = await state();
            if (current.resetting) throw new Refusal(409);
            const since = new Date(Date.now() - 90 * 86400000);
            const page = await getDocsFromServer(query(attempts, where('createdAt', '>=', since),
                orderBy('createdAt', 'desc'), limit(90)));
            return page.docs.map(data).filter(value => value.generation === current.generation);
        },
        erase
    };
}

async function readPayload(req, max) {
    if (req.headers['content-type'] !== 'application/json') throw new Refusal(415);
    if (Number(req.headers['content-length']) > max) throw new Refusal(413);
    let size = 0;
    const chunks = [];
    // Keep the connection writable on rejection so the client can receive the error.
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > max) throw new Refusal(413);
        chunks.push(chunk);
    }
    let payload;
    try { payload = JSON.parse(Buffer.concat(chunks)); }
    catch (_) { throw new Refusal(400); }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Refusal(400);
    return payload;
}

export async function startHistoryPreview({ passphrase, proxy, tls, port = 3000 }) {
    requireDemoEmulators();
    if (typeof passphrase !== 'string' || passphrase.length < 16 || passphrase.length > 128) {
        throw new Error('A dedicated preview passphrase of 16–128 characters is required.');
    }
    if (Boolean(proxy) === Boolean(tls)) throw new Error('Select a verified proxy or loopback HTTPS.');
    if (proxy) validateProxy(proxy);

    const passwordHash = digest(passphrase);
    const app = initializeApp({ projectId, apiKey: 'demo-api-key' }, 'preview-' + randomBytes(12).toString('hex'));
    const workspace = await mkdtemp(path.join(tmpdir(), 'history-flow-preview-'));
    let server;
    async function close() {
        if (server?.listening) {
            server.closeAllConnections();
            await new Promise(resolve => server.close(resolve));
        }
        await deleteApp(app);
        await rm(workspace, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
    }

    try {
        const artifact = path.join(workspace, 'web');
        const build = await buildIphonePreview(artifact, null, { gatewayPreview: true });
        const publicFiles = new Set(build.files);
        const store = await ownerStore(app, passphrase);
        const sessions = new Map();
        let eraseJob, failures = 0, loginWindow = 0;
        let origin = proxy?.origin;

        function session(req) {
            const matches = (req.headers.cookie || '').split(';').map(part => part.trim())
                .filter(part => part.startsWith(cookieName + '='));
            if (matches.length !== 1) return null;
            const token = matches[0].slice(cookieName.length + 1);
            return sessions.get(token) > Date.now() ? token : null;
        }

        async function handle(req, res) {
            const json = (code, value = null, headers = {}) =>
                res.writeHead(code, { 'Content-Type': 'application/json', ...headers }).end(JSON.stringify(value));
            res.setHeader('Content-Security-Policy', csp);
            res.setHeader('X-Content-Type-Options', 'nosniff');
            res.setHeader('Referrer-Policy', 'no-referrer');
            res.setHeader('Cache-Control', 'private, no-store');
            res.setHeader('Vary', 'Cookie');
            res.setHeader('X-C4-Preview-Build', build.buildId);
            try {
                if (proxy ? req.headers['tailscale-user-login'] !== proxy.owner : req.headers.host !== new URL(origin).host) {
                    throw new Refusal(403);
                }
                const target = req.url;
                const method = req.method;
                if (!target.startsWith('/__c4/')) {
                    const requested = target.split('?')[0];
                    const name = requested === '/' ? 'index.html' : requested.slice(1);
                    if (method !== 'GET' || !publicFiles.has(name)) throw new Refusal(404);
                    res.writeHead(200, { 'Content-Type': type[path.extname(name)] || 'application/octet-stream' });
                    return res.end(await readFile(path.join(artifact, name)));
                }

                if ((req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin') ||
                    (method !== 'GET' && req.headers.origin !== origin)) throw new Refusal(403);
                const token = session(req);
                const cookie = (value, seconds) => ({
                    'Set-Cookie': cookieName + '=' + value + '; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=' + seconds
                });
                if (target === '/__c4/session') {
                    if (method === 'GET') return json(200, token ? store.identity : null);
                    if (method === 'DELETE') {
                        if (token) sessions.delete(token);
                        return json(200, null, cookie('', 0));
                    }
                    if (method !== 'POST') throw new Refusal(405);
                    if (Date.now() >= loginWindow) { loginWindow = Date.now() + 60000; failures = 0; }
                    if (failures >= 8) throw new Refusal(429);
                    // Reserve a slot before reading to throttle concurrent attempts as well.
                    failures += 1;
                    const body = await readPayload(req, 2048);
                    if (Object.keys(body).length !== 1 || typeof body.password !== 'string' ||
                        !timingSafeEqual(passwordHash, digest(body.password))) throw new Refusal(401);
                    failures = 0;
                    for (const [key, expires] of sessions) if (expires <= Date.now()) sessions.delete(key);
                    if (token) sessions.delete(token);
                    if (sessions.size >= 16) sessions.delete(sessions.keys().next().value);
                    const next = randomBytes(32).toString('hex');
                    sessions.set(next, Date.now() + sessionSeconds * 1000);
                    return json(200, store.identity, cookie(next, sessionSeconds));
                }
                if (!token) throw new Refusal(401);
                if (target === '/__c4/state' && method === 'GET') return json(200, await store.state());
                if (target === '/__c4/attempts' && method === 'GET') return json(200, await store.list());
                if (target === '/__c4/attempts' && method === 'POST') {
                    const body = await readPayload(req, 24 * 1024);
                    if (typeof body.attemptId !== 'string' || !validAttemptId.test(body.attemptId) ||
                        Object.hasOwn(body, 'createdAt')) throw new Refusal(400);
                    await store.create(body);
                    return json(201);
                }
                const match = attemptRoute.exec(target);
                if (match && method === 'GET') return json(200, await store.read(match[1]));
                if (target === '/__c4/reset' && method === 'POST') {
                    if (!eraseJob) eraseJob = store.erase().finally(() => { eraseJob = undefined; });
                    await eraseJob;
                    return json(200);
                }
                throw new Refusal(404);
            } catch (error) {
                req.resume();
                if (res.headersSent) return res.destroy();
                const status = error instanceof Refusal ? error.status : error.code === 'permission-denied' ? 403 : 503;
                return json(status);
            }
        }

        server = proxy ? httpServer(handle) : httpsServer(tls, handle);
        server.requestTimeout = 15000;
        server.headersTimeout = 10000;
        server.listen(port, '127.0.0.1');
        await once(server, 'listening');
        origin ??= 'https://127.0.0.1:' + server.address().port;
        return { origin, port: server.address().port, buildId: build.buildId, close };
    } catch (error) {
        await close();
        throw error;
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const passphrase = process.env.HISTORY_PREVIEW_PASSPHRASE;
    delete process.env.HISTORY_PREVIEW_PASSPHRASE;
    try {
        const stopFile = process.env.HISTORY_PREVIEW_STOP_FILE;
        if (process.argv.length !== 2 || !stopFile || !path.isAbsolute(stopFile)) {
            throw new Error('Use the verified Windows start script.');
        }
        const settings = JSON.parse(process.env.HISTORY_PREVIEW_PROXY_PROFILE);
        const preview = await startHistoryPreview({ passphrase, proxy: settings, port: 3000 });
        let stopping = false;
        function stop() {
            if (stopping) return;
            stopping = true;
            clearInterval(poll);
            void preview.close();
        }
        const poll = setInterval(async () => {
            try { await access(stopFile); stop(); }
            catch (error) { if (error.code !== 'ENOENT') stop(); }
        }, 500);
        for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, stop);
        console.log('C-4 loopback gateway ready. Build ' + preview.buildId);
    } catch (_) {
        console.error('C-4 gateway refused to start. Check the test targets, emulator and passphrase.');
        process.exitCode = 1;
    }
}
