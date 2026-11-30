(function (root) {
    'use strict';

    const history = root.HistoryFlowV2History;
    const sdk = root.firebase;
    // A production build never inserts this bootstrap. The additional check also
    // prevents a copied artifact from sending data to emulator ports on another device.
    if (!root.isSecureContext || root.location.hostname !== '127.0.0.1' || !sdk || !history) return;
    const app = sdk.initializeApp({ projectId: history.demoProject, apiKey: 'demo-api-key' }, 'history-flow-demo');
    const auth = app.auth();
    auth.useEmulator('http://127.0.0.1:19099', { disableWarnings: true });
    const db = app.firestore();
    db.useEmulator('127.0.0.1', 18080);
    const serverTimestamp = sdk.firestore.FieldValue.serverTimestamp;
    const queue = history.outbox({
        get length() { return root.localStorage.length; },
        key: index => root.localStorage.key(index),
        getItem: key => root.localStorage.getItem(key),
        setItem: (key, value) => root.localStorage.setItem(key, value),
        removeItem: key => root.localStorage.removeItem(key)
    });
    const attempts = uid => db.collection('users').doc(uid).collection('historyFlowAttempts');
    const control = uid => db.collection('users').doc(uid).collection('historyFlowControl').doc('state');
    const allowedEmail = /^[a-z0-9._+-]{1,48}@example\.test$/i;
    const snapshots = new Set(), inFlight = new Map();
    let current, state, message = '', accountVersion = 0;
    let ready = Promise.resolve();

    function deadline(promise) {
        let timeout;
        return Promise.race([promise, new Promise((_, reject) => {
            timeout = setTimeout(() => reject(new Error(history.syncError)), 6500);
        })]).finally(() => clearTimeout(timeout));
    }

    function send(info) {
        if (info !== undefined) message = info;
        const pending = current ? queue.get(current.uid) : [];
        const status = { email: current?.email ?? null, ready: Boolean(state && !state.resetting),
            resetting: state?.resetting === true, pending: pending.length,
            pendingResults: pending.reduce((sum, item) => ({
                correct: sum.correct + (Number.isInteger(item.correctCount) ? item.correctCount : 0),
                total: sum.total + (Number.isInteger(item.totalSlots) ? item.totalSlots : 0)
            }), { correct: 0, total: 0 }), message };
        for (const handler of snapshots) handler(status);
    }

    async function loadState(uid) {
        const reference = control(uid);
        const prior = await deadline(reference.get({ source: 'server' }));
        if (prior.exists) return prior.data();
        return deadline(db.runTransaction(async transaction => {
            const latest = await transaction.get(reference);
            if (latest.exists) return latest.data();
            const next = { generation: 0, resetting: false };
            transaction.set(reference, next);
            return next;
        }));
    }

    const backend = {
        create: (uid, attempt) => {
            if (uid !== auth.currentUser?.uid) throw new Error(history.syncError);
            return deadline(attempts(uid).doc(attempt.attemptId).set({ ...attempt, createdAt: serverTimestamp() }));
        },
        read: async (uid, attemptId) => {
            if (uid !== auth.currentUser?.uid) throw new Error(history.syncError);
            return (await deadline(attempts(uid).doc(attemptId).get({ source: 'server' }))).data();
        }
    };

    async function sync(refresh = false) {
        if (!current) return;
        const { uid } = current;
        const version = accountVersion;
        try {
            const loaded = refresh ? await loadState(uid) : await ready;
            if (version !== accountVersion || !loaded) return;
            state = loaded;
            ready = Promise.resolve(loaded);
            if (state.resetting) {
                send('履歴消去が中断しています。設定から再開できます。');
                return;
            }
            const pending = queue.get(uid);
            let discarded = false;
            for (const item of pending) {
                if (version !== accountVersion) return;
                if (item.generation !== loaded.generation) {
                    queue.drop(uid, item.attemptId);
                    discarded = true;
                    continue;
                }
                const key = uid + '/' + item.attemptId;
                if (!inFlight.has(key)) inFlight.set(key, history.persist(backend, uid, item)
                    .then(() => queue.drop(uid, item.attemptId)).finally(() => inFlight.delete(key)));
                await inFlight.get(key);
            }
            if (version === accountVersion) send(discarded ? '履歴消去より前の未同期データは引き継ぎませんでした。'
                : pending.length ? '同期を確認しました。' : '');
        } catch (_) {
            if (version === accountVersion) send(history.syncError);
        }
    }

    auth.onAuthStateChanged(user => {
        current = user && allowedEmail.test(user.email || '') && !user.isAnonymous ? user : null;
        const version = ++accountVersion;
        state = undefined;
        ready = current ? loadState(current.uid).then(value => {
            if (version === accountVersion) {
                state = value;
                send(value.resetting ? '履歴消去が中断しています。設定から再開できます。' : '');
            }
            return value;
        }).catch(() => {
            if (version === accountVersion) send('履歴への接続を確認できません。再試行してください。');
            return undefined;
        }) : Promise.resolve();
        send('');
        void sync();
    });
    root.addEventListener('online', () => void sync(true));

    root.HistoryFlowDemo = Object.freeze({
        observe(handler) { snapshots.add(handler); send(); },
        async login(email, password, create = false) {
            if (!allowedEmail.test(email) || password.length < 8 || password.length > 128) {
                throw new Error('テスト専用の @example.test と8文字以上の専用パスワードを使ってください。');
            }
            if (create) await deadline(auth.createUserWithEmailAndPassword(email, password));
            else await deadline(auth.signInWithEmailAndPassword(email, password));
        },
        logout: () => auth.signOut(),
        retry: () => sync(true),
        capture() {
            return current && state && !state.resetting
                ? { uid: current.uid, generation: state.generation, attemptId: root.crypto.randomUUID() }
                : null;
        },
        save(ticket, data) {
            if (!ticket || ticket.uid !== current?.uid || ticket.generation !== state?.generation || state.resetting) {
                if (current) send('この試行の開始時に履歴へ接続できなかったか、履歴設定が変わりました。採点結果はこの画面で確認できます。');
                return Promise.resolve();
            }
            const durable = queue.put(ticket.uid, data);
            send(durable ? '履歴を保存しています…' : '端末に保留を保存できません。この画面を閉じずに同期してください。');
            return sync();
        },
        async load() {
            const uid = current?.uid;
            const version = accountVersion;
            const currentState = uid && await loadState(uid);
            if (!currentState || currentState.resetting || version !== accountVersion) throw new Error(history.syncError);
            const since = new Date(Date.now() - 90 * 86400000);
            const snapshot = await deadline(attempts(uid).where('createdAt', '>=', since)
                .orderBy('createdAt', 'desc').limit(90).get({ source: 'server' }));
            if (version !== accountVersion) throw new Error(history.syncError);
            return snapshot.docs.map(doc => doc.data()).filter(value => value.generation === currentState.generation)
                .map(value => ({ ...value, at: value.createdAt.toMillis(), slots: history.decodeSlots(value.slots) }));
        },
        async reset() {
            if (!current) throw new Error(history.syncError);
            const { uid } = current;
            const version = accountVersion;
            const reference = control(uid);
            const started = await deadline(db.runTransaction(async tx => {
                const snapshot = await tx.get(reference);
                const record = snapshot.data();
                if (record.resetting) return record;
                const next = { generation: record.generation + 1, resetting: true };
                tx.set(reference, next);
                return next;
            }));
            if (version === accountVersion) {
                state = started;
                ready = Promise.resolve(state);
                send('履歴を消去しています…');
            }
            while (version === accountVersion) {
                const page = await deadline(attempts(uid).limit(20).get({ source: 'server' }));
                if (page.empty) break;
                const batch = db.batch();
                for (const item of page.docs) batch.delete(item.ref);
                await deadline(batch.commit());
            }
            if (version !== accountVersion) return;
            await deadline(db.runTransaction(async tx => {
                const record = (await tx.get(reference)).data();
                if (record.generation !== started.generation) throw new Error(history.syncError);
                if (record.resetting) tx.set(reference, { generation: started.generation, resetting: false });
            }));
            if (version !== accountVersion) return;
            await sync(true);
            send('デモ履歴を消去しました。');
        }
    });
})(window);
