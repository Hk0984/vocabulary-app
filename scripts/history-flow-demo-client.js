(function (root, backend) {
    'use strict';

    const history = root.HistoryFlowV2History;
    if (!backend || !history) return;
    const queue = history.outbox({
        get length() { return root.localStorage.length; },
        key: index => root.localStorage.key(index),
        getItem: key => root.localStorage.getItem(key),
        setItem: (key, value) => root.localStorage.setItem(key, value),
        removeItem: key => root.localStorage.removeItem(key)
    });
    const snapshots = new Set(), inFlight = new Map();
    let current, state, message = '', accountVersion = 0;
    let ready = Promise.resolve();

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

    root.HistoryFlowDemo = Object.freeze({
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
            send('デモ履歴を消去しました。');
        }
    });
})(window, historyFlowDemoTransport);
