const historyFlowDemoTransport = (function (root) {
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
    const attempts = uid => db.collection('users').doc(uid).collection('historyFlowAttempts');
    const control = uid => db.collection('users').doc(uid).collection('historyFlowControl').doc('state');
    const allowedEmail = /^[a-z0-9._+-]{1,48}@example\.test$/i;
    function deadline(promise) {
        let timeout;
        return Promise.race([promise, new Promise((_, reject) => {
            timeout = setTimeout(() => reject(new Error(history.syncError)), 6500);
        })]).finally(() => clearTimeout(timeout));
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

    return {
        create: (uid, attempt) => {
            if (uid !== auth.currentUser?.uid) throw new Error(history.syncError);
            return deadline(attempts(uid).doc(attempt.attemptId).set({ ...attempt, createdAt: serverTimestamp() }));
        },
        read: async (uid, attemptId) => {
            if (uid !== auth.currentUser?.uid) throw new Error(history.syncError);
            return (await deadline(attempts(uid).doc(attemptId).get({ source: 'server' }))).data();
        },
        state: loadState,
        observe(handler) {
            auth.onAuthStateChanged(user => handler(user && allowedEmail.test(user.email || '') && !user.isAnonymous ? user : null));
        },
        async login(email, password, create = false) {
            if (!allowedEmail.test(email) || password.length < 8 || password.length > 128) {
                throw new Error('テスト専用の @example.test と8文字以上の専用パスワードを使ってください。');
            }
            if (create) await deadline(auth.createUserWithEmailAndPassword(email, password));
            else await deadline(auth.signInWithEmailAndPassword(email, password));
        },
        logout: () => auth.signOut(),
        async list(uid) {
            const since = new Date(Date.now() - 90 * 86400000);
            const snapshot = await deadline(attempts(uid).where('createdAt', '>=', since)
                .orderBy('createdAt', 'desc').limit(90).get({ source: 'server' }));
            return snapshot.docs.map(doc => {
                const value = doc.data();
                return { ...value, createdAt: value.createdAt.toMillis() };
            });
        },
        async reset(uid, stillCurrent) {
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
})(window);
