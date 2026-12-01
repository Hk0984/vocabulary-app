(function (root) {
    'use strict';

    const history = root.HistoryFlowV2History;
    function create(backend, { pilot = false } = {}) {
        if (!backend) return;
        const queue = history.outbox({
            get length() { return root.localStorage.length; },
            key: index => root.localStorage.key(index),
            getItem: key => root.localStorage.getItem(key),
            setItem: (key, value) => root.localStorage.setItem(key, value),
            removeItem: key => root.localStorage.removeItem(key)
        }, pilot ? 'history-flow-v2-pilot-pending:' : undefined);
        const snapshots = new Set(), inFlight = new Map();
        let current, state, message = '', accountVersion = 0;
        let ready = Promise.resolve();

        function send(info) {
            if (info !== undefined) message = info;
            const pending = current ? queue.get(current.uid) : [];
            const status = { uid: current?.uid ?? null, email: current?.email ?? null, ready: Boolean(state && !state.resetting),
                resetting: state?.resetting === true, pending: pending.length,
                pendingResults: pending.reduce((sum, item) => ({
                    correct: sum.correct + (Number.isInteger(item.correctCount) ? item.correctCount : 0),
                    total: sum.total + (Number.isInteger(item.totalSlots) ? item.totalSlots : 0)
                }), { correct: 0, total: 0 }), message };
            for (const handler of snapshots) handler(status);
        }

        async function sync(refresh = false) {
            if (!current) return;
            const { uid } = current;
            const version = accountVersion;
            try {
                const loaded = refresh ? await backend.state(uid) : await ready;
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

        backend.observe(user => {
            current = user;
            const version = ++accountVersion;
            state = undefined;
            ready = current ? backend.state(current.uid).then(value => {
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
        root.addEventListener('online', () => void (backend.connectionLost?.() ? backend.reconnect() : sync(true)));

        return Object.freeze({
            pilot,
            observe(handler) { snapshots.add(handler); send(); },
            ownerOnly: backend.ownerOnly === true,
            login: backend.login,
            logout: backend.logout,
            retry: async () => { if (backend.connectionLost?.()) await backend.reconnect(); return sync(true); },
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
                const currentState = uid && await backend.state(uid);
                if (!currentState || currentState.resetting || version !== accountVersion) throw new Error(history.syncError);
                const items = await backend.list(uid);
                if (version !== accountVersion) throw new Error(history.syncError);
                return items.filter(value => value.generation === currentState.generation)
                    .map(({ createdAt, ...value }) => ({ ...value, at: createdAt, slots: history.decodeSlots(value.slots) }));
            },
            async reset() {
                if (!current) throw new Error(history.syncError);
                const { uid } = current;
                const version = accountVersion;
                state = { ...state, resetting: true };
                ready = Promise.resolve(state);
                send('履歴を消去しています…');
                try {
                    await backend.reset(uid, () => version === accountVersion);
                } catch (error) {
                    if (version === accountVersion) await sync(true);
                    throw error;
                }
                if (version !== accountVersion) return;
                await sync(true);
                send(pilot ? '長文履歴を消去しました。' : 'デモ履歴を消去しました。');
            }
        });
    }

    function deadline(promise) {
        let timeout;
        return Promise.race([promise, new Promise((_, reject) => {
            timeout = setTimeout(() => reject(new Error(history.syncError)), 6500);
        })]).finally(() => clearTimeout(timeout));
    }

    function firestore(db, serverTimestamp, allowed) {
        const attempts = uid => db.collection('users').doc(uid).collection('historyFlowAttempts');
        const control = uid => db.collection('users').doc(uid).collection('historyFlowControl').doc('state');
        async function loadState(uid) {
            if (!allowed(uid)) throw new Error(history.syncError);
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

        return {
            create: (uid, attempt) => {
                if (!allowed(uid)) throw new Error(history.syncError);
                return deadline(attempts(uid).doc(attempt.attemptId).set({ ...attempt, createdAt: serverTimestamp() }));
            },
            read: async (uid, attemptId) => {
                if (!allowed(uid)) throw new Error(history.syncError);
                return (await deadline(attempts(uid).doc(attemptId).get({ source: 'server' }))).data();
            },
            state: loadState,
            async list(uid) {
                if (!allowed(uid)) throw new Error(history.syncError);
                const since = new Date(Date.now() - 90 * 86400000);
                const snapshot = await deadline(attempts(uid).where('createdAt', '>=', since)
                    .orderBy('createdAt', 'desc').limit(90).get({ source: 'server' }));
                return snapshot.docs.map(doc => {
                    const value = doc.data();
                    return { ...value, createdAt: value.createdAt.toMillis() };
                });
            },
            async reset(uid, stillCurrent) {
                if (!allowed(uid)) throw new Error(history.syncError);
                const reference = control(uid);
                const started = await deadline(db.runTransaction(async tx => {
                    const snapshot = await tx.get(reference);
                    const record = snapshot.data();
                    if (record.resetting) return record;
                    const next = { generation: record.generation + 1, resetting: true };
                    tx.set(reference, next);
                    return next;
                }));
                while (stillCurrent()) {
                    const page = await deadline(attempts(uid).limit(20).get({ source: 'server' }));
                    if (page.empty) break;
                    const batch = db.batch();
                    for (const item of page.docs) batch.delete(item.ref);
                    await deadline(batch.commit());
                }
                if (!stillCurrent()) return;
                await deadline(db.runTransaction(async tx => {
                    const record = (await tx.get(reference)).data();
                    if (record.generation !== started.generation) throw new Error(history.syncError);
                    if (record.resetting) tx.set(reference, { generation: started.generation, resetting: false });
                }));
            }
        };
    }

    function productionPilot(auth, db, serverTimestamp, project) {
        if (!root.isSecureContext || !project || auth.app?.options?.projectId !== project || db.app?.options?.projectId !== project ||
            typeof serverTimestamp !== 'function') return;

        let notify, active, unsubscribe, expiry, generation = 0, opened = false;
        const allowed = uid => active?.uid === uid && auth.currentUser?.uid === uid && active.until > Date.now();
        const controller = create({
            ...firestore(db, serverTimestamp, allowed),
            observe(handler) { notify = handler; }
        }, { pilot: true });

        function stop() {
            generation += 1;
            unsubscribe?.();
            unsubscribe = undefined;
            clearTimeout(expiry);
            if (active) {
                active = undefined;
                notify(null);
            }
        }

        function check() {
            const user = auth.currentUser;
            if (!user || user.isAnonymous || !user.providerData?.some(provider => provider.providerId === 'password') ||
                unsubscribe) return;
            const version = generation;
            unsubscribe = db.collection('historyFlowPilot').doc(user.uid).onSnapshot(
                { includeMetadataChanges: true }, snapshot => {
                    if (version !== generation || auth.currentUser?.uid !== user.uid || snapshot.metadata.fromCache) return;
                    const permit = snapshot.data();
                    const until = permit?.expiresAt?.toMillis?.();
                    if (permit?.enabled !== true || Object.keys(permit).length !== 2 ||
                        !Number.isFinite(until) || until <= Date.now()) {
                        stop();
                        return;
                    }
                    clearTimeout(expiry);
                    expiry = setTimeout(stop, Math.min(until - Date.now(), 2147483647));
                    const first = !active;
                    active = { uid: user.uid, until };
                    if (first) notify(user);
                }, () => {
                    if (version === generation) stop();
                });
        }

        auth.onAuthStateChanged(() => {
            stop();
            if (opened && root.document.getElementById('flowV2Page')?.style.display === '') check();
        });
        return Object.freeze({ ...controller, open() { opened = true; check(); } });
    }

    root.HistoryFlowV2Client = Object.freeze({ create, firestore, deadline, productionPilot });
})(window);
