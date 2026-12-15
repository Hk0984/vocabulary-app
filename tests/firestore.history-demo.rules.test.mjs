import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { readFileSync } from 'node:fs';
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { initializeApp, deleteApp } from 'firebase/app';
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth, signInAnonymously, signInWithEmailAndPassword } from 'firebase/auth';
import { collection, connectFirestoreEmulator, deleteDoc, doc, getDocFromServer, getDocs, getFirestore,
    limit, query, serverTimestamp, setDoc, updateDoc } from 'firebase/firestore';
import '../history-flow-v2-history.js';
import { buildHistoryReleaseRules } from '../scripts/build-history-release-rules.mjs';

const projectId = HistoryFlowV2History.demoProject;
if (process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:18080' ||
    process.env.FIREBASE_AUTH_EMULATOR_HOST !== '127.0.0.1:19099' ||
    (process.env.GCLOUD_PROJECT && process.env.GCLOUD_PROJECT !== projectId)) {
    throw new Error('Start these tests with the loopback demo emulators from firebase.history-demo.json.');
}

const rules = readFileSync(new URL('../firestore.history-demo.rules', import.meta.url), 'utf8');
let env;
const apps = [];
const state = (db, uid) => doc(db, 'users', uid, 'historyFlowControl', 'state');
const path = (db, uid, id) => doc(db, 'users', uid, 'historyFlowAttempts', id);
const fresh = (db, uid) => setDoc(state(db, uid), { generation: 0, resetting: false });
const owner = id => env.authenticatedContext(id, { firebase: { sign_in_provider: 'password' } }).firestore();

function attempt(fields = {}) {

    return { attemptId: randomUUID(), schemaVersion: 1, generation: 0, passageId: 'reading', revision: 2, unitId: 'unit',
        patternId: 'mixed', difficulty: 'standard', mode: 'normal', hintUsed: false, correctCount: 1, totalSlots: 2,
        perfect: false, slots: 'item:concept/term:choice:standard:c1:h0:a|b;result:concept/term:text:standard:c0:h0:a|b', ...fields };
}

const create = (db, uid, payload) => setDoc(path(db, uid, payload.attemptId), { ...payload, createdAt: serverTimestamp() });

before(async () => {
    env = await initializeTestEnvironment({ projectId, firestore: { host: '127.0.0.1', port: 18080, rules } });
});
after(async () => {
    await Promise.all(apps.map(app => deleteApp(app)));
    await env?.cleanup();
});

test('only signed-in owners can create, get and query long-form attempts', async () => {
    const alice = owner('alice');
    await assertSucceeds(fresh(alice, 'alice'));
    const value = attempt();
    await assertSucceeds(create(alice, 'alice', value));
    await assertSucceeds(getDocFromServer(path(alice, 'alice', value.attemptId)));
    const list = db => query(collection(db, 'users', 'alice', 'historyFlowAttempts'), limit(90));
    assert.equal((await assertSucceeds(getDocs(list(alice)))).size, 1);
    for (const db of [owner('bob'), env.unauthenticatedContext().firestore(),
        env.authenticatedContext('alice', { firebase: { sign_in_provider: 'anonymous' } }).firestore()]) {
        await assertFails(create(db, 'alice', attempt()));
        await assertFails(getDocFromServer(path(db, 'alice', value.attemptId)));
        await assertFails(getDocs(list(db)));
    }
    await assertFails(getDocs(collection(alice, 'users', 'alice', 'historyFlowAttempts')));
});

test('rejects raw answers, extra fields, bad types, old generations and oversized attempts', async () => {
    const db = owner('types');
    await assertSucceeds(fresh(db, 'types'));
    const value = attempt();
    for (const invalid of [
        { answer: 'private answer' }, { totalSlots: '2' }, { correctCount: 2 }, { generation: 1 },
        { slots: [{ rawAnswer: 'private' }] }, { slots: value.slots.replace(':c1:', ':bogus:') },
        { slots: value.slots.replace('a|b', Array(17).fill('x').join('|')) },
        { slots: Array(13).fill(value.slots).join(';') }, { slots: 'a'.repeat(18001) }
    ]) await assertFails(create(db, 'types', attempt(invalid)));
    const slots = Array.from({ length: 12 }, (_, n) =>
        'blank_' + n + ':concept/term:choice:standard:c1:h0:' +
        Array.from({ length: 16 }, (_, i) => 'k' + i + 'a'.repeat(70)).join('|')).join(';');
    const maximum = attempt({ slots, totalSlots: 12, correctCount: 12, perfect: true });
    await assertSucceeds(create(db, 'types', maximum));
});

test('create-only history and the generation fence support resumable deletion', async () => {
    const db = owner('reset');
    const uid = 'reset';
    await fresh(db, uid);
    const v = attempt();
    await create(db, uid, v);
    const ref = path(db, uid, v.attemptId);
    await assertFails(create(db, uid, v));
    await assertFails(updateDoc(ref, { correctCount: 2 }));
    await assertFails(deleteDoc(ref));
    await assertFails(updateDoc(state(db, uid), { generation: 2 }));
    await assertSucceeds(setDoc(state(db, uid), { generation: 1, resetting: true }));
    await assertFails(create(db, uid, attempt()));
    await assertFails(create(db, uid, attempt({ generation: 1 })));
    await assertSucceeds(deleteDoc(ref));
    await assertSucceeds(setDoc(state(db, uid), { generation: 1, resetting: false }));
    await assertFails(create(db, uid, v));
    await assertSucceeds(create(db, uid, attempt({ generation: 1 })));
});

function client() {
    const app = initializeApp({ projectId, apiKey: 'demo-api-key' }, randomUUID());
    apps.push(app);
    const auth = getAuth(app), db = getFirestore(app);
    connectAuthEmulator(auth, 'http://127.0.0.1:19099', { disableWarnings: true });
    connectFirestoreEmulator(db, '127.0.0.1', 18080);
    return { auth, db };
}

test('auth emulator and two clients confirm lost acknowledgements and parallel independent attempts', async () => {
    const first = client(), second = client(), guest = client();
    const email = randomUUID() + '@example.test', password = 'synthetic-only-1234';
    const { user } = await createUserWithEmailAndPassword(first.auth, email, password);
    const peer = await signInWithEmailAndPassword(second.auth, email, password);
    const anon = await signInAnonymously(guest.auth);
    await assertFails(fresh(guest.db, anon.user.uid));
    const uid = user.uid;
    assert.equal(peer.user.uid, uid);
    await fresh(first.db, uid);
    const uncertain = attempt();
    const backend = (db, loseReply) => ({
        async create(userId, value) {
            await create(db, userId, value);
            if (loseReply) throw Error('simulated lost response');
        },
        async read(userId, id) { return (await getDocFromServer(path(db, userId, id))).data(); }
    });
    await Promise.all([
        HistoryFlowV2History.persist(backend(first.db, true), uid, uncertain),
        HistoryFlowV2History.persist(backend(second.db, false), uid, attempt())
    ]);
    await HistoryFlowV2History.persist(backend(second.db, false), uid, uncertain);
    assert.equal((await getDocs(query(collection(second.db, 'users', uid, 'historyFlowAttempts'), limit(10)))).size, 2);
});

test('existing progress path keeps its separate access and key shapes', async () => {
    const db = owner('existing');
    for (const [id, key] of [['English', 'id_7'], ['history_questions', 'history_sample']]) {
        const ref = doc(db, 'users', 'existing', 'progress', id);
        await assertSucceeds(setDoc(ref, { [key]: { total: 1 } }));
        await assertSucceeds(updateDoc(ref, { [key + '.total']: 2 }));
        await assertSucceeds(deleteDoc(ref));
    }
});

test('a recursive owner grant bypasses a protected collection; the candidate preserves the reset boundary', async () => {
    const uid = 'candidate_boundary';
    const db = owner(uid);
    await fresh(db, uid);
    const value = attempt();
    await assertSucceeds(create(db, uid, value));
    await assertFails(updateDoc(path(db, uid, value.attemptId), { correctCount: 2 }));

    // The broad grant has been removed from all candidate files. Recreate it only for this negative control.
    const legacy = 'match /users/{userId}/{document=**} { allow read, write: if request.auth != null && request.auth.uid == userId; }';
    const comparison = await initializeTestEnvironment({ projectId, firestore: {
        host: '127.0.0.1', port: 18080, rules: rules.replace(/}\s*}\s*$/, legacy + '\n}\n}')
    } });
    try {
        const sameOwner = comparison.authenticatedContext(uid, { firebase: { sign_in_provider: 'password' } }).firestore();
        await assertSucceeds(updateDoc(path(sameOwner, uid, value.attemptId), { correctCount: 2 }));
    } finally {
        await comparison.cleanup();
        const reloaded = await initializeTestEnvironment({ projectId, firestore: { host: '127.0.0.1', port: 18080, rules } });
        await reloaded.cleanup();
    }
    const progress = doc(db, 'users', uid, 'progress', 'history_questions');
    await assertSucceeds(setDoc(progress, { history_sample: { total: 1 } }));
    await assertSucceeds(deleteDoc(progress));
    assert.equal((await assertSucceeds(getDocFromServer(path(db, uid, value.attemptId)))).exists(), true);
});

test('progress-only rollback freezes stored history and an interrupted reset until the candidate is restored', async () => {
    const uid = 'rollback_boundary';
    const db = owner(uid);
    const item = attempt();
    const interrupted = { generation: 1, resetting: true };
    const history = query(collection(db, 'users', uid, 'historyFlowAttempts'), limit(90));
    await fresh(db, uid);
    await create(db, uid, item);
    const original = (await getDocFromServer(path(db, uid, item.attemptId))).data();
    await setDoc(state(db, uid), interrupted);

    const options = { host: '127.0.0.1', port: 18080 };
    const rollbackRules = readFileSync(new URL('../firestore.improved.rules', import.meta.url), 'utf8');
    const rollback = await initializeTestEnvironment({ projectId, firestore: { ...options, rules: rollbackRules } });
    try {
        for (const client of [db, owner('other_rollback'), env.unauthenticatedContext().firestore()]) {
            await assertFails(getDocFromServer(path(client, uid, item.attemptId)));
            await assertFails(getDocs(query(collection(client, 'users', uid, 'historyFlowAttempts'), limit(90))));
            await assertFails(getDocFromServer(state(client, uid)));
        }
        await assertFails(create(db, uid, attempt({ generation: 1 })));
        await assertFails(updateDoc(path(db, uid, item.attemptId), { correctCount: 0 }));
        await assertFails(deleteDoc(path(db, uid, item.attemptId)));
        await assertFails(updateDoc(state(db, uid), { resetting: false }));
        await assertFails(deleteDoc(state(db, uid)));
        for (const [sheetId, key] of [['English', 'id_7'], ['history_questions', 'history_sample']]) {
            const progress = doc(db, 'users', uid, 'progress', sheetId);
            await assertSucceeds(setDoc(progress, { [key]: { total: 1 } }));
            await assertSucceeds(updateDoc(progress, { [key + '.total']: 2 }));
            assert.equal((await getDocFromServer(progress)).data()[key].total, 2);
            await assertFails(getDocFromServer(doc(owner('other_rollback'), 'users', uid, 'progress', sheetId)));
            await assertSucceeds(deleteDoc(progress));
        }
        await assertSucceeds(getDocs(collection(db, 'users', uid, 'progress')));
    } finally {
        await rollback.cleanup();
        const reloaded = await initializeTestEnvironment({ projectId, firestore: { ...options, rules } });
        await reloaded.cleanup();
    }

    assert.deepEqual((await getDocFromServer(state(db, uid))).data(), interrupted);
    assert.deepEqual((await getDocFromServer(path(db, uid, item.attemptId))).data(), original);
    assert.equal((await getDocs(history)).size, 1);
    await assertFails(create(db, uid, attempt()));
    await assertFails(create(db, uid, attempt({ generation: 1 })));
    await assertSucceeds(deleteDoc(path(db, uid, item.attemptId)));
    await assertSucceeds(setDoc(state(db, uid), { ...interrupted, resetting: false }));
    await assertFails(create(db, uid, item));
    await assertSucceeds(create(db, uid, attempt({ generation: 1 })));
});

test('production Rules use an administrator-only global switch for all password accounts and preserve history', async () => {
    const options = { host: '127.0.0.1', port: 18080 };
    const candidate = await buildHistoryReleaseRules();
    assert.equal(readFileSync(new URL('../docs/firestore.history-release.rules', import.meta.url), 'utf8'), candidate);
    const release = await initializeTestEnvironment({ projectId, firestore: { ...options, rules: candidate } });
    try {
        const existing = client(), newcomer = client(), guest = client();
        const register = ({ auth }) => createUserWithEmailAndPassword(auth, randomUUID() + '@example.test', 'synthetic-only-1234');
        const { user: { uid } } = await register(existing);
        const { user: { uid: guestUid } } = await signInAnonymously(guest.auth);
        const db = existing.db, outside = newcomer.db;
        const setting = firestore => doc(firestore, 'historyFlowSettings', 'global');
        const grant = (firestore, userId) => doc(firestore, 'historyFlowPilot', userId);
        const adminWrite = value => release.withSecurityRulesDisabled(context => value
            ? setDoc(setting(context.firestore()), value) : deleteDoc(setting(context.firestore())));
        await release.withSecurityRulesDisabled(context => setDoc(grant(context.firestore(), uid),
            { enabled: true, expiresAt: new Date(Date.now() + 86400000) }));
        assert.equal((await assertSucceeds(getDocFromServer(setting(db)))).exists(), false);
        await assertFails(fresh(db, uid));
        await assertFails(setDoc(setting(db), { enabled: true }));
        await assertFails(getDocs(collection(db, 'historyFlowSettings')));
        await assertFails(getDocFromServer(grant(db, uid)));
        await assertFails(getDocFromServer(setting(guest.db)));
        await assertFails(getDocFromServer(setting(release.unauthenticatedContext().firestore())));

        await adminWrite({ enabled: true });
        const { user: { uid: newUid } } = await register(newcomer);
        await assertSucceeds(getDocFromServer(setting(outside)));
        await assertSucceeds(fresh(db, uid));
        await assertSucceeds(fresh(outside, newUid));
        await assertFails(fresh(guest.db, guestUid));
        const sameUidGuest = release.authenticatedContext(uid, { firebase: { sign_in_provider: 'anonymous' } }).firestore();
        await assertFails(getDocFromServer(state(sameUidGuest, uid)));
        await assertFails(getDocFromServer(grant(db, uid)));
        await assertFails(updateDoc(setting(db), { enabled: false }));
        await assertFails(deleteDoc(setting(outside)));
        const trial = attempt();
        const ref = path(db, uid, trial.attemptId);
        const retry = {
            create: (userId, value) => create(db, userId, value),
            read: async (userId, id) => (await getDocFromServer(path(db, userId, id))).data()
        };
        await assertSucceeds(create(outside, newUid, attempt()));
        await HistoryFlowV2History.persist(retry, uid, trial);
        await HistoryFlowV2History.persist(retry, uid, trial);
        const list = query(collection(db, 'users', uid, 'historyFlowAttempts'), limit(90));
        assert.equal((await assertSucceeds(getDocs(list))).size, 1);
        const original = (await assertSucceeds(getDocFromServer(ref))).data();
        const peer = path(outside, uid, trial.attemptId);
        await assertFails(getDocFromServer(peer));
        await assertFails(getDocs(query(collection(outside, 'users', uid, 'historyFlowAttempts'), limit(90))));
        await assertFails(create(outside, uid, attempt()));
        await assertFails(deleteDoc(peer));
        await assertFails(updateDoc(ref, { correctCount: 0 }));

        for (const invalid of [{ enabled: false }, { enabled: 'true' }, { enabled: true, extra: true }, {}, null]) {
            await adminWrite(invalid);
            await assertFails(getDocFromServer(state(db, uid)));
            await assertFails(getDocFromServer(ref));
            await assertFails(getDocs(list));
            await assertFails(create(db, uid, attempt()));
            await assertFails(deleteDoc(ref));
            await assertFails(updateDoc(state(db, uid), { resetting: true, generation: 1 }));
        }
        const progress = doc(outside, 'users', newUid, 'progress', 'history_questions');
        await assertSucceeds(setDoc(progress, { history_example: { total: 1 } }));
        await assertSucceeds(getDocs(collection(outside, 'users', newUid, 'progress')));
        await assertSucceeds(deleteDoc(progress));

        await adminWrite({ enabled: true });
        assert.deepEqual((await assertSucceeds(getDocFromServer(ref))).data(), original);
        await assertSucceeds(setDoc(state(db, uid), { generation: 1, resetting: true }));
        await assertSucceeds(deleteDoc(ref));
        await assertSucceeds(setDoc(state(db, uid), { generation: 1, resetting: false }));
        await assertFails(create(db, uid, trial));
    } finally {
        await release.cleanup();
        const reloaded = await initializeTestEnvironment({ projectId, firestore: { ...options, rules } });
        await reloaded.cleanup();
    }
});
