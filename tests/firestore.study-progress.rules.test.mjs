import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { assertFails, assertSucceeds, initializeTestEnvironment } from '@firebase/rules-unit-testing';
import firebase from 'firebase/compat/app';
import 'firebase/compat/auth';
import 'firebase/compat/firestore';
import { collection, deleteDoc, doc, getDocFromServer, getDocs, limit, query, serverTimestamp, setDoc, updateDoc } from 'firebase/firestore';
import '../study-progress-core.js';
import '../study-progress-store.js';
import { buildStudyProgressRules } from '../scripts/build-study-progress-rules.mjs';

const projectId = 'demo-vocab-app-security';
if (process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:18080' ||
    process.env.FIREBASE_AUTH_EMULATOR_HOST !== '127.0.0.1:19099' ||
    (process.env.GCLOUD_PROJECT && process.env.GCLOUD_PROJECT !== projectId)) {
    throw new Error('Use the loopback demo emulators.');
}
const core = globalThis.StudyProgressCore, { cloud } = globalThis.StudyProgressStorage;
const apps = [];
let env;
const owner = uid => env.authenticatedContext(uid, { firebase: { sign_in_provider: 'password' } }).firestore();
const day = core.parseDay('2026-12-02');
const record = (db, uid, id) => doc(db, 'users', uid, 'studyProgressRecords', id);
const config = db => doc(db, 'studyProgressSettings', 'global');
const progress = (db, uid) => doc(db, 'users', uid, 'progress', 'history_questions');
const goal = (db, uid, id) => doc(db, 'users', uid, 'studyProgressGoals', id);
const toggle = value => env.withSecurityRulesDisabled(ctx => value === undefined
    ? deleteDoc(config(ctx.firestore())) : setDoc(config(ctx.firestore()), value));
const manual = (data = {}) => ({ ...core.empty(), source: 'manual', kind: 'manual', revision: 1, day, mutation: core.id(),
    subject: '数学', material: '問題集', genre: '外部学習', unit: '', format: '外部学習', activeMs: 60_000, note: '', loggedAt: Date.now(), ...data });

before(async () => {
    env = await initializeTestEnvironment({ projectId, firestore: { host: '127.0.0.1', port: 18080, rules: await buildStudyProgressRules() } });
});
after(async () => {
    await Promise.all(apps.map(app => app.delete()));
    await env?.cleanup();
});

test('settings fail closed and can be modified only in the administrator context', async () => {
    const uid = 'new-switch', db = owner(uid), id = core.id();
    for (const value of [undefined, { enabled: 'true' }, { enabled: true, other: 1 }, { enabled: false }]) {
        await toggle(value);
        await assertFails(setDoc(record(db, uid, id), manual()));
        await assertFails(getDocFromServer(record(db, uid, id)));
    }
    await assertFails(setDoc(config(db), { enabled: true }));
    await toggle({ enabled: true });
    await assertSucceeds(getDocFromServer(config(db)));
    await assertSucceeds(setDoc(record(db, uid, id), manual()));
    await toggle({ enabled: false });
    await assertFails(getDocFromServer(record(db, uid, id)));
    await toggle({ enabled: true });
    assert.ok((await getDocFromServer(record(db, uid, id))).exists());
});

test('owner and bounded queries only; existing progress and history permissions are preserved', async () => {
    const uid = 'new-owner', db = owner(uid), id = core.id();
    await assertSucceeds(setDoc(record(db, uid, id), manual()));
    const list = client => query(collection(client, 'users', uid, 'studyProgressRecords'), limit(200));
    assert.equal((await getDocs(list(db))).size, 1);
    await assertFails(getDocs(collection(db, 'users', uid, 'studyProgressRecords')));
    await assertFails(getDocs(query(collection(db, 'users', uid, 'studyProgressRecords'), limit(201))));
    for (const other of [owner('else'), env.unauthenticatedContext().firestore(),
        env.authenticatedContext(uid, { firebase: { sign_in_provider: 'anonymous' } }).firestore()]) {
        await assertFails(getDocFromServer(record(other, uid, id)));
        await assertFails(getDocs(list(other)));
        await assertFails(setDoc(record(other, uid, core.id()), manual()));
        await assertFails(setDoc(goal(other, uid, 'daily'), { revision: 1, mutation: core.id(), deleted: false, scope: 'daily', name: '', minutes: 30 }));
    }
    const legacy = { history_test: { correct: 1, incorrect: 0 } };
    await assertSucceeds(setDoc(progress(db, uid), legacy));
    assert.deepEqual((await getDocFromServer(progress(db, uid))).data(), legacy);
    await assertFails(getDocFromServer(progress(owner('else'), uid)));
    const attempt = { attemptId: randomUUID(), schemaVersion: 1, generation: 0, passageId: 'reading', revision: 1, unitId: 'unit',
        patternId: 'mixed', difficulty: 'standard', mode: 'normal', hintUsed: false, correctCount: 1, totalSlots: 2,
        perfect: false, slots: 'a:concept/term:choice:standard:c1:h0:;b:concept/term:text:standard:c0:h0:', createdAt: serverTimestamp() };
    const history = doc(db, 'users', uid, 'historyFlowAttempts', attempt.attemptId);
    const switchRef = client => doc(client, 'historyFlowSettings', 'global');
    await env.withSecurityRulesDisabled(ctx => setDoc(switchRef(ctx.firestore()), { enabled: true }));
    await assertSucceeds(setDoc(doc(db, 'users', uid, 'historyFlowControl', 'state'), { generation: 0, resetting: false }));
    await assertSucceeds(setDoc(history, attempt));
    await toggle({ enabled: false });
    assert.ok((await getDocFromServer(progress(db, uid))).exists());
    assert.ok((await getDocFromServer(history)).exists());
    await toggle({ enabled: true });
});

test('validates counters, allowed fields, times, goal scopes and immutable automatic records', async () => {
    const uid = 'new-shape', db = owner(uid);
    for (const bad of [{ rawAnswer: 'X' }, { day: 0 }, { activeMs: 60001 }, { subject: '' }, { note: 'x'.repeat(1001) },
        { offered: 4, answered: 3, correct: 4 }, { revision: 2 }, { slotOffered: 2 }]) {
        await assertFails(setDoc(record(db, uid, core.id()), manual(bad)));
    }
    const id = core.id(), { note, loggedAt, ...app } = manual({ source: 'app', kind: 'long', offered: 1, answered: 1, correct: 0,
        originals: 1, slotOffered: 12, slots: 12, slotCorrect: 11, activeMs: 120_000, mutation: id,
        startedAt: core.startOf(day), endedAt: core.startOf(day) + 120_000, sessionId: core.id() });
    await assertFails(setDoc(record(db, uid, id), { ...app, startedAt: app.startedAt - 1 }));
    await assertFails(setDoc(record(db, uid, id), { ...app, slotCorrect: 13 }));
    await assertSucceeds(setDoc(record(db, uid, id), app));
    const quizId = core.id();
    const quiz = { ...app, kind: 'quiz', mutation: quizId, originals: 0, slotOffered: 0, slots: 0, slotCorrect: 0 };
    await assertFails(setDoc(record(db, uid, quizId), { ...quiz, materialId: 'unqualified' }));
    await assertSucceeds(setDoc(record(db, uid, quizId), { ...quiz, materialId: 'vocab.v1.synthetic.0' }));
    const memoryId = core.id();
    const memory = { ...quiz, kind: 'memory', mutation: memoryId, answered: 0, confirmed: 1, materialId: 'vocab.v1.synthetic.0' };
    await assertFails(setDoc(record(db, uid, memoryId), { ...memory, answered: 1 }));
    await assertFails(setDoc(record(db, uid, memoryId), { ...memory, confirmed: 2 }));
    await assertSucceeds(setDoc(record(db, uid, memoryId), memory));
    await assertFails(updateDoc(record(db, uid, id), { revision: 2, mutation: core.id() }));
    await assertFails(deleteDoc(record(db, uid, id)));
    const daily = { revision: 1, mutation: core.id(), deleted: false, scope: 'daily', name: '', minutes: 30 };
    await assertFails(setDoc(goal(db, uid, 'weekly'), daily));
    await assertFails(setDoc(goal(db, uid, 'daily'), { ...daily, minutes: 1441 }));
    await assertSucceeds(setDoc(goal(db, uid, 'daily'), daily));
    await assertFails(updateDoc(goal(db, uid, 'daily'), { minutes: 60 }));
});

function client() {
    const app = firebase.initializeApp({ projectId, apiKey: 'demo-local-key' }, randomUUID());
    apps.push(app);
    const auth = app.auth(), db = app.firestore();
    auth.useEmulator('http://127.0.0.1:19099', { disableWarnings: true });
    db.useEmulator('127.0.0.1', 18080);
    return { auth, db };
}

test('real Auth clients use versioned transactions, retry safely and read an edited or deleted record across devices', async () => {
    const first = client(), second = client();
    const email = randomUUID() + '@example.test', password = 'synthetic-password-123';
    const { user } = await first.auth.createUserWithEmailAndPassword(email, password);
    await second.auth.signInWithEmailAndPassword(email, password);
    const a = cloud(first.db, user.uid), b = cloud(second.db, user.uid);
    assert.equal(await a.enabled(), true);
    const id = core.id();
    const original = { type: 'record', id, payload: { id, ...manual({ note: '元の記録' }) } };
    assert.deepEqual(await a.write(original), { saved: original.payload });
    assert.deepEqual(await a.write(original), { saved: original.payload });
    assert.equal((await b.list(day, day)).records.length, 1);
    const edit = note => ({ ...original, payload: { ...original.payload, revision: 2, mutation: core.id(), note } });
    const results = await Promise.all([a.write(edit('端末A')), b.write(edit('端末B'))]);
    assert.equal(results.filter(item => item.saved).length, 1);
    assert.equal(results.filter(item => item.conflict).length, 1);
    const tombstone = { id, day, source: 'manual', revision: 3, mutation: core.id(), deleted: true };
    assert.deepEqual(await b.write({ ...original, payload: tombstone }), { saved: tombstone });
    assert.deepEqual((await a.list(day, day)).records, [tombstone]);
    const daily = { id: 'daily', revision: 1, mutation: core.id(), deleted: false, scope: 'daily', name: '', minutes: 45 };
    await a.write({ id: daily.id, type: 'goal', payload: daily });
    assert.deepEqual(await b.goals(), [daily]);
});

test('usage batches are immutable and only accessible by their password owner while enabled', async () => {
    const uid = 'usage-owner', id = core.id(), start = core.startOf(day);
    const ref = db => doc(db, 'users', uid, 'studyUsage', id);
    const batch = { revision: 1, mutation: id, day, spans: [start, start + 1000], awake: [] };
    const own = ref(owner(uid)), other = ref(owner('different'));
    await toggle({ enabled: true });
    await assertFails(setDoc(other, batch));
    await assertFails(setDoc(own, { ...batch, spans: [start - 1, start] }));
    await assertSucceeds(setDoc(own, batch));
    await assertSucceeds(getDocFromServer(own));
    await assertFails(getDocFromServer(other));
    await assertFails(setDoc(own, batch));
    await assertFails(deleteDoc(own));
    await assertSucceeds(setDoc(record(owner(uid), uid, core.id()), manual({ format: '塾' })));
    await toggle({ enabled: false });
    await assertFails(getDocFromServer(own));
});

test('daily export queries run as the signed-in owner and return only projected fields', async () => {
    const { readFile } = await import('node:fs/promises');
    const { runInNewContext } = await import('node:vm');
    const code = await readFile(new URL('../integrations/daily/Daily.gs', import.meta.url), 'utf8');
    await toggle({ enabled: true });
    const { user } = await client().auth.createUserWithEmailAndPassword(randomUUID() + '@example.test', 'synthetic-password-123');
    const id = core.id(), start = core.startOf(day);
    await setDoc(record(owner(user.uid), user.uid, core.id()), manual({ note: 'private', format: '参考書・問題集' }));
    await setDoc(doc(owner(user.uid), 'users', user.uid, 'studyUsage', id),
        { day, mutation: id, revision: 1, spans: [start, start + 5000], awake: [] });
    const url = 'http://127.0.0.1:18080/v1/projects/' + projectId + '/databases/(default)/documents/users/' + user.uid + ':runQuery';
    let body, reply = [{ readTime: 'empty' }];
    const api = runInNewContext(code + '\n({queryDays, dailyRow})', { StudyProgressCore: core, UrlFetchApp: {
        fetch(_, options) {
            body = options.payload;
            return { getResponseCode: () => 200, getContentText: () => JSON.stringify(reply) };
        }
    } });
    async function read(name) {
        const query = () => api.queryDays(url, 'mock', name, day - 6, day);
        reply = [{ readTime: 'empty' }];
        query();
        const response = await fetch(url, { method: 'POST', body, headers: {
            'Content-Type': 'application/json', Authorization: 'Bearer ' + await user.getIdToken()
        } });
        assert.equal(response.status, 200);
        reply = await response.json();
        assert.doesNotMatch(JSON.stringify(reply), /private/);
        return query();
    }
    const result = api.dailyRow(day, await read('studyProgressRecords'), await read('studyUsage'), 'now');
    assert.equal(result[1], 5);
    assert.equal(result[5], 60);
    assert.equal(result[9], 60);
});

test('app checkpoints finalize once, reject immutable edits and cannot roll back after delayed delivery', async () => {
    await toggle({ enabled: true });
    const { auth, db } = client();
    const { user } = await auth.createUserWithEmailAndPassword(randomUUID() + '@example.test', 'synthetic-password-123');
    const backend = cloud(db, user.uid);
    const id = core.id(), sessionId = core.id(), at = core.startOf(day);
    const row = { ...core.empty(), id, source: 'app', kind: 'reading', day, subject: '世界史',
        material: '配信通史', genre: '配信', format: '通史', unit: '1', sessionId, startedAt: at, offered: 1 };
    const snapshot = (revision, seconds, draft = true) => ({
        type: 'record', id, payload: { ...row, revision, activeMs: seconds * 1000,
            endedAt: at + seconds * 1000, spans: [at, at + seconds * 1000],
            ...(draft ? { provisional: true, mutation: core.id() } : { mutation: id }) }
    });
    const first = snapshot(1, 50), second = snapshot(2, 100), last = snapshot(3, 110, false);
    assert.deepEqual((await backend.write(first)).saved, first.payload);
    assert.deepEqual((await backend.write(second)).saved, second.payload);
    assert.deepEqual((await backend.write(first)).saved, second.payload);
    assert.deepEqual((await backend.write(last)).saved, last.payload);
    assert.deepEqual((await backend.write(second)).saved, last.payload);
    assert.deepEqual((await backend.list(day, day)).records, [last.payload]);
    const own = owner(user.uid);
    await assertFails(updateDoc(record(own, user.uid, id), { provisional: true, revision: 4, mutation: core.id() }));
    await assertSucceeds(setDoc(record(own, user.uid, core.id()), manual({ format: '世界史通史', spans: [at, at + 60000] })));
    const guest = env.authenticatedContext(user.uid, { firebase: { sign_in_provider: 'anonymous' } }).firestore();
    await assertFails(getDocFromServer(progress(guest, user.uid)));
});
