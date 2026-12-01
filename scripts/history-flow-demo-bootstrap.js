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
    const client = root.HistoryFlowV2Client;
    const allowedEmail = /^[a-z0-9._+-]{1,48}@example\.test$/i;
    const allowed = uid => uid === auth.currentUser?.uid;
    return {
        ...client.firestore(db, sdk.firestore.FieldValue.serverTimestamp, allowed),
        observe(handler) {
            auth.onAuthStateChanged(user => handler(user && allowedEmail.test(user.email || '') && !user.isAnonymous ? user : null));
        },
        async login(email, password, create = false) {
            if (!allowedEmail.test(email) || password.length < 8 || password.length > 128) {
                throw new Error('テスト専用の @example.test と8文字以上の専用パスワードを使ってください。');
            }
            if (create) await client.deadline(auth.createUserWithEmailAndPassword(email, password));
            else await client.deadline(auth.signInWithEmailAndPassword(email, password));
        },
        logout: () => auth.signOut()
    };
})(window);
