// ============================================================
// 単語学習アプリ script.js
// ============================================================


// ============================================================
// Firebase 設定
// ============================================================

const FIREBASE_CONFIG = {
    apiKey: "AIzaSyAXflojJlDfwkAXcTcHMRSXCzeNiWICs4Y",
    authDomain: "vocab-app-f6f57.firebaseapp.com",
    projectId: "vocab-app-f6f57",
    storageBucket: "vocab-app-f6f57.firebasestorage.app",
    messagingSenderId: "167837450502",
    appId: "1:167837450502:web:afbae5b8e8dd8381c91e87"
};


// ============================================================
// Google Sheets 設定
// ============================================================

const GOOGLE_SHEETS_API_KEY = "AIzaSyAVnvuKTzKDq8hUcoEpIhEMveldEIdhWGQ";

const SHEET_ID =
    "1AB15tNzU9n5yjjcHRhsYDfFZ2ftJ0CpXI2df2UetU6Q";


// ============================================================
// Firebase
// ============================================================

let app;
let auth;
let db;
let currentUser = null;


// ============================================================
// アプリ状態
// ============================================================

let SHEETS = [];
let selectedSheet = null;
let studyWords = [];
let selectedGenreWords = [];
let studyChoicePool = [];

let currentIndex = 0;
let currentWord = null;
let currentDisplayMeaning = "";
let currentChoiceMeanings = new Map();
let choiceDictionary;
let choiceDictionaryRequest;

let progress = {};
let progressLoad = { status: "idle", uid: null, request: 0 };
let accountGeneration = 0;
let progressRenderRequest = 0;
let progressViewContext = null;
let pageGeneration = 0;
let sheetSelectionRequest = 0;
let historyQuestions = [];
const historyFilters = {periods:new Set(),centuries:new Set(),areas:new Set()};
let settingsUseHistory = false;
let vocabularySettingsSnapshot = null;
let currentSettingsGenre;
let historySettingsSnapshot = {mode:'normal',count:'10'};

const defaultStudySettings = {
    mode: "normal",
    activity: "quiz",
    meaningDisplay: "normal",
    format: "frontToBack",
    count: 10,
    rangeMode: "all"
};
let studySettings = { ...defaultStudySettings };

let sessionResults = [];
let sessionCorrect = 0;
let sessionAnswered = 0;
let sessionActivity = 'quiz';
let sessionGeneration = 0;
const studyWorkspace = globalThis.StudyWorkspace?.database();
globalThis.studyPublicCache = (key, rows) => studyWorkspace?.publicSheet(key, rows);
const materialContent = new Map();
let workspaceState, workspacePending = new Map(), workspaceSync, workspaceRetry, workspaceRetryDelay = 5000;
let catalogLoad;
let vocabularyCheckpoint = null;
let vocabularyScope = null;
let memoryRevealed = false;
let memorySaving = false;

let authMode = "login";
let creatingAnonymousUser = false;


// ============================================================
// 初期化
// ============================================================

document.addEventListener("DOMContentLoaded", async () => {

    try {

        app = firebase.initializeApp(FIREBASE_CONFIG);

        auth = firebase.auth();
        db = firebase.firestore();

        await auth.setPersistence(
            firebase.auth.Auth.Persistence.LOCAL
        );

        auth.onAuthStateChanged(handleAuthStateChanged);
        const productionHistory = window.HistoryFlowV2Client?.productionHistory(auth, db, firebase.firestore.FieldValue?.serverTimestamp,
            FIREBASE_CONFIG.projectId);
        if (productionHistory) {
            window.HistoryFlowV2Production = productionHistory;
            window.dispatchEvent(new Event("history-flow-production-ready"));
        }

    } catch (error) {

        console.error("Firebase initialization error.");

        const message =
            document.getElementById("homeMessage");

        if (message) {
            message.textContent =
                "アプリの初期化に失敗しました。";
        }
    }

    updateRangeUI();
    updateBeginStudyButton();
    document.getElementById("settingsPage")?.addEventListener?.("change", () => {
        saveStudySettings();
        updateBeginStudyButton();
    });
    window.addEventListener?.('online', () => { workspaceRetryDelay = 5000; void flushStudyActions(); });
});


// The same buttons handle pointer and keyboard answers.
const quizKeyboardScreens = [
    { id: "studyPage", choices: "#choices > button.choice", next: "nextButton" },
    { id: "historyQuiz", choices: "#historyChoices > button.choice", next: "historyNext" },
    { id: "flowV2Contemporary", choices: "#flowV2FChoices > button.choice", next: "flowV2FNext" },
    { id: "flowQuiz", choices: "#flowChoices > button.flow-choice", next: "flowNext" }
];

document.addEventListener("keydown", event => {
    const { key, target } = event;
    const enter = key === "Enter";
    if ((!enter && !/^[1-4]$/.test(key)) || event.defaultPrevented || event.isComposing ||
        event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;

    if (navigator.userAgentData?.mobile || /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
        (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)) return;
    if (target?.isContentEditable || target?.closest?.("input, select, textarea, [role='textbox']")) return;

    const screen = quizKeyboardScreens.find(({ id }) => document.getElementById(id)?.getClientRects().length);
    if (!screen) return;

    const choices = [...document.querySelectorAll(screen.choices)];
    if (screen.id === "flowQuiz" && !choices.length) return;
    const next = document.getElementById(screen.next);
    const canAdvance = next && !next.disabled && next.getClientRects().length;
    const choice = choices[Number(key) - 1];

    if (enter) {
        const focusedControl = target?.closest?.("button, a[href], summary, [role='button']");
        if (focusedControl && focusedControl !== next && !choices.includes(focusedControl)) return;
    }

    const button = canAdvance
        ? (enter || choice?.classList.contains("quiz-selected") ? next : null)
        : (choice && !choice.disabled ? choice : null);
    if (!button) return;

    event.preventDefault();
    if (!event.repeat) button.click();
});


// ============================================================
// ページ切り替え
// ============================================================

function showPage(pageId) {
    pageGeneration += 1;
    document.body?.classList.remove('study-active');
    const menu = document.getElementById('headerMenu');
    if (menu) menu.open = false;

    const pages =
        document.querySelectorAll("main > section");

    pages.forEach(page => {
        page.style.display = "none";
    });

    const target =
        document.getElementById(pageId);

    if (!target) {
        console.warn(
            `Page not found: ${pageId}`
        );
        return;
    }

    const protectedPages = [
        "settingsPage",
        "studyPage",
        "accountPage"
    ];

    if (
        protectedPages.includes(pageId) &&
        !currentUser && !(pageId === 'settingsPage' && selectedSheet === 'history_questions')
    ) {

        const home =
            document.getElementById("homePage");

        if (home) {
            home.style.display = "";
        }

        window.StudyProgress?.page('homePage');
        return;
    }

    target.style.display = "";
    window.StudyProgress?.page(pageId);

    if (pageId === "sheetPage") {
        renderSheetList();
        void globalThis.StudyDashboard?.refresh();
    }

    if (pageId === "settingsPage") {
        configureGenreSettings();
        updateRangeUI();
        updateBeginStudyButton();
        updateFormatLabels();
    }

    if (pageId === "progressPage") {
        loadProgressSheetList();
        window.openLongHistory?.();
    }

    if (pageId === "accountPage") {
        updateAccountPage();
    }

    window.scrollTo(0, 0);
}


// ============================================================
// ナビゲーション
// ============================================================

function showNavigation() {

    const nav =
        document.getElementById("mainNav");

    if (nav) {
        nav.style.display = "flex";
    }
}


function hideNavigation() {

    const nav =
        document.getElementById("mainNav");

    if (nav) {
        nav.style.display = "flex";
    }
}


// ============================================================
// ヘッダー認証ボタン
// ============================================================

function handleHeaderAuthButton() {

    if (!currentUser) {

        openLoginPage();

        return;
    }

    if (currentUser.isAnonymous) {

        openRegisterPage();

        return;
    }

    logout();
}


function updateHeader() {
    const button = document.getElementById('headerAuthButton');
    const account = document.getElementById('headerAccount');
    if (button) button.textContent = !currentUser ? 'ログインする' :
        currentUser.isAnonymous ? 'アカウント登録' : 'ログアウト';
    if (account) account.hidden = !currentUser || currentUser.isAnonymous;
}

function openStudyTop() {
    showPage('sheetPage');
}

// ============================================================
// ログインページ
// ============================================================

function openLoginPage() {

    authMode = "login";

    updateAuthPage();

    showPage("authPage");
}


function openRegisterPage() {

    authMode = "register";

    updateAuthPage();

    showPage("authPage");
}


function updateAuthPage() {

    const title =
        document.getElementById("authTitle");

    const button =
        document.getElementById("authButton");

    const toggle =
        document.getElementById(
            "toggleAuthButton"
        );

    const passwordInput =
        document.getElementById(
            "passwordInput"
        );

    if (authMode === "login") {

        if (title) {
            title.textContent = "ログイン";
        }

        if (button) {
            button.textContent = "ログイン";
        }

        if (toggle) {
            toggle.textContent =
                "新規登録はこちら";
        }

        if (passwordInput) {
            passwordInput.autocomplete =
                "current-password";
        }

    } else {

        if (title) {
            title.textContent =
                "アカウント作成";
        }

        if (button) {
            button.textContent =
                "アカウントを作成";
        }

        if (toggle) {
            toggle.textContent =
                "ログインはこちら";
        }

        if (passwordInput) {
            passwordInput.autocomplete =
                "new-password";
        }
    }

    clearAuthMessage();
}


// ============================================================
// ログイン／登録モード切替
// ============================================================

function toggleAuthMode() {

    if (authMode === "login") {

        authMode = "register";

    } else {

        authMode = "login";
    }

    updateAuthPage();
}


// ============================================================
// ログイン／登録処理
// ============================================================

async function handleAuth() {

    const emailInput =
        document.getElementById(
            "emailInput"
        );

    const passwordInput =
        document.getElementById(
            "passwordInput"
        );

    if (!emailInput || !passwordInput) {
        return;
    }

    const email =
        emailInput.value.trim();

    const password =
        passwordInput.value;

    if (!email || !password) {

        showAuthMessage(
            "メールアドレスとパスワードを入力してください。",
            true
        );

        return;
    }

    if (password.length < 6) {

        showAuthMessage(
            "パスワードは6文字以上にしてください。",
            true
        );

        return;
    }

    try {

        clearAuthMessage();

        // ----------------------------------------------------
        // ログイン
        // ----------------------------------------------------

        if (authMode === "login") {

            await auth.signInWithEmailAndPassword(
                email,
                password
            );

            showAuthMessage(
                "ログインしました。"
            );

            return;
        }


        // ----------------------------------------------------
        // 匿名ユーザーからアカウントへ移行
        // ----------------------------------------------------

        if (
            currentUser &&
            currentUser.isAnonymous
        ) {

            const credential =
                firebase.auth.EmailAuthProvider
                    .credential(
                        email,
                        password
                    );

            await currentUser.linkWithCredential(
                credential
            );
            await loadProgress();

            showAuthMessage(
                "アカウント登録が完了しました。"
            );

            updateHeader();
            updateAccountPage();

            return;
        }


        // ----------------------------------------------------
        // 新規アカウント作成
        // ----------------------------------------------------

        await auth.createUserWithEmailAndPassword(
            email,
            password
        );

        showAuthMessage(
            "アカウントを作成しました。"
        );

    } catch (error) {

        console.error("Authentication error.");

        showAuthMessage(
            translateAuthError(error),
            true
        );
    }
}


// ============================================================
// 認証エラー翻訳
// ============================================================

function translateAuthError(error) {

    const code =
        error?.code || "";

    const messages = {

        "auth/invalid-email":
            "メールアドレスの形式が正しくありません。",

        "auth/user-not-found":
            "このメールアドレスのアカウントが見つかりません。",

        "auth/wrong-password":
            "パスワードが正しくありません。",

        "auth/invalid-credential":
            "メールアドレスまたはパスワードが正しくありません。",

        "auth/email-already-in-use":
            "このメールアドレスはすでに使用されています。",

        "auth/weak-password":
            "パスワードは6文字以上にしてください。",

        "auth/user-disabled":
            "このアカウントは無効になっています。",

        "auth/network-request-failed":
            "ネットワークエラーが発生しました。",

        "auth/too-many-requests":
            "試行回数が多すぎます。しばらく待ってから再度お試しください。",

        "auth/credential-already-in-use":
            "このメールアドレスはすでに別のアカウントで使用されています。"
    };

    return (
        messages[code] ||
        "認証中にエラーが発生しました。"
    );
}


// ============================================================
// 認証メッセージ
// ============================================================

function showAuthMessage(
    message,
    isError = false
) {

    const element =
        document.getElementById(
            "authMessage"
        );

    if (!element) {
        return;
    }

    element.textContent =
        message;

    element.classList.toggle(
        "error",
        isError
    );
}


function clearAuthMessage() {

    const element =
        document.getElementById(
            "authMessage"
        );

    if (!element) {
        return;
    }

    element.textContent = "";

    element.classList.remove(
        "error"
    );
}


// ============================================================
// 匿名利用
// ============================================================

async function startAsAnonymous() {

    if (!auth) {
        return;
    }

    try {

        creatingAnonymousUser = true;

        if (
            currentUser &&
            currentUser.isAnonymous
        ) {

            showPage("sheetPage");

            return;
        }

        if (currentUser) {

            showPage("sheetPage");

            return;
        }

        await auth.signInAnonymously();

    } catch (error) {

        console.error("Anonymous login error.");

        const message =
            document.getElementById(
                "homeMessage"
            );

        if (message) {
            message.textContent =
                "匿名での開始に失敗しました。";
        }

    } finally {

        creatingAnonymousUser = false;
    }
}


// ============================================================
// ログアウト
// ============================================================

async function logout() {

    if (!auth) {
        return;
    }

    try {

        await auth.signOut();

        currentUser = null;
        resetProgressLoad(null);

        showPage("homePage");

    } catch (error) {

        console.error("Logout error.");

        alert(
            "ログアウトに失敗しました。"
        );
    }
}


// ============================================================
// Google Sheets ジャンル一覧取得
// ============================================================

function loadSheets() {
    const account = captureAccountContext();
    if (catalogLoad?.generation === account.generation) return catalogLoad.promise;
    const request = { generation: account.generation };
    catalogLoad = request;
    request.promise = fetchSheetList(account).finally(() => { if (catalogLoad === request) catalogLoad = undefined; });
    return request.promise;
}

async function fetchSheetList(account) {
    const container =
        document.getElementById(
            "sheetList"
        );

    renderSheetList();

    try {

        const url =
            `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}` +
            `?fields=sheets.properties` +
            `&key=${GOOGLE_SHEETS_API_KEY}`;

        const response =
            await fetch(url);

        if (!response.ok) {

            throw new Error(
                `Google Sheets API error: ${response.status}`
            );
        }

        const data =
            await response.json();
        if (!isCurrentAccount(account)) return;

        SHEETS = window.StudyMaterials.catalog(SHEET_ID, data.sheets || []);
        const allowed = new Set(SHEETS.map(sheet => sheet.materialId));
        for (const id of materialContent.keys()) if (!allowed.has(id)) materialContent.delete(id);
        void studyWorkspace?.publicSheet('list:' + SHEET_ID, SHEETS).catch(() => {});
        renderSheetList();
        void globalThis.StudyDashboard?.refresh();

    } catch (error) {

        if (!isCurrentAccount(account)) return;
        console.error("Google Sheets のジャンル一覧を取得できませんでした。");

        const cached = await studyWorkspace?.publicSheet('list:' + SHEET_ID).catch(() => undefined);
        if (!isCurrentAccount(account)) return;
        SHEETS = cached ?? [];
        if (container) {

            renderSheetList();
            const notice = document.createElement('p');
            notice.textContent = cached ? '端末に保存された教材一覧です。' : '通常教材の一覧を取得できませんでした。';
            container.prepend(notice);
        }
    }
}


// ============================================================
// シートの問題データ取得
// ============================================================

function fetchStudySheet(spreadsheetId, sheetName, range = '', value = 'formattedValue', options) {
    const query = new URLSearchParams({
        ranges: "'" + sheetName.replaceAll("'", "''") + "'" + (range ? '!' + range : ''),
        fields: 'sheets(properties(sheetId,title,hidden,sheetType),data(rowData(values(' + value + '))))',
        key: GOOGLE_SHEETS_API_KEY
    });
    return fetch('https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(spreadsheetId) + '?' + query, options);
}

const chronicleSheetRequests = new Map();
const chronicleSheetInterval = 10 * 60 * 1000;

async function syncChronicleSheet(account, force = false) {
    if (!account.uid || !studyWorkspace || !isCurrentAccount(account) || currentUser.isAnonymous) return;
    const state = await studyWorkspace.account(account.uid);
    const source = state?.chronicleSheet;
    if (!source || !isCurrentAccount(account) || navigator.onLine === false) return state;
    const id = JSON.stringify([account.uid, account.generation, source.id, source.gid]);
    const previous = chronicleSheetRequests.get(id);
    if (previous?.pending) return previous.pending;
    if (!force && Date.now() - Math.max(source.checkedAt ?? 0, previous?.at ?? 0) < chronicleSheetInterval) {
        if (previous?.issue) throw previous.issue;
        return state;
    }
    const request = { at: Date.now() };
    request.pending = (async () => {
        const core = window.StudyChronicle;
        const response = await fetchStudySheet(source.id, core.sheetTitle, 'A1:B502', 'userEnteredValue',
            { signal: AbortSignal.timeout(12000), cache: 'no-store' });
        if (!response.ok) throw new Error('配信シートを取得できません。教材用ファイルの共有設定を確認してください。');
        const rows = core.sheetRows(await response.json(), source);
        if (!isCurrentAccount(account)) return;
        return studyWorkspace.account(account.uid, stored => {
            const current = stored.chronicleSheet;
            if (!isCurrentAccount(account) || current?.id !== source.id || current.gid !== source.gid) return stored;
            const { rows: lessons } = core.merge(stored.chronicles ?? [], rows);
            stored.chronicles = lessons;
            current.checkedAt = Date.now();
            return stored;
        });
    })().catch(issue => {
        request.issue = issue;
        throw issue;
    }).finally(() => {
        request.pending = null;
        for (const [key, old] of chronicleSheetRequests) {
            if (!old.pending && Date.now() - old.at >= chronicleSheetInterval) chronicleSheetRequests.delete(key);
        }
    });
    chronicleSheetRequests.set(id, request);
    return request.pending;
}

async function fetchSheetData(sheetName) {
    const material = SHEETS.find(sheet => sheet.title === sheetName);
    if (!material) throw new Error('Unknown material.');
    const requested = material.materialId;
    let response;
    try {
        response = await fetchStudySheet(SHEET_ID, sheetName);
    } catch (error) {
        const cached = await studyWorkspace?.publicSheet(requested).catch(() => undefined);
        if (cached) return cached;
        throw error;
    }
    if (!response.ok) throw new Error('Could not read material.');
    const data = await response.json();
    const sheet = data.sheets?.[0];
    if (data.sheets?.length !== 1 || sheet.properties?.sheetId !== material.sheetId ||
        sheet.properties.title !== sheetName || sheet.properties.hidden) {
        throw new Error('The material list has changed.');
    }
    const rows = (sheet.data?.[0]?.rowData ?? []).map(row => (row.values ?? []).map(cell => cell.formattedValue ?? ''));
    void studyWorkspace?.publicSheet(requested, rows).catch(() => {});
    return rows;
}


// ============================================================
// 後方互換用
// ============================================================

async function fetchSheetCSV(sheetName) {
    return fetchSheetData(sheetName);
}


// ============================================================
// シートデータ解析
// ============================================================

function parseSheetData(values) {
    return window.StudyMaterials.validate(values, AttributeTags.parse).words;
}

async function materialWords(sheetName, values) {
    const material = SHEETS.find(sheet => sheet.title === sheetName);
    if (!material?.materialId) return { words: parseSheetData(values), issues: [] };
    const core = window.StudyMaterials;
    const { words, issues, conflicts } = core.validate(values, AttributeTags.parse);
    const revisions = window.StudyMaterialLinks.revisions[material.materialId];
    return { words: await core.identify(words, material, revisions), issues, conflicts };
}

function readStudyMaterial(title, fresh = false) {
    const sheet = SHEETS.find(material => material.title === title);
    if (!sheet?.materialId) return fetchSheetData(title).then(values => materialWords(title, values));
    const memo = materialContent.get(sheet.materialId);
    if (!fresh && memo?.title === title && Date.now() - memo.at < 300_000) return memo.promise;
    const request = { title, at: Date.now() };
    request.promise = fetchSheetData(title).then(values => materialWords(title, values)).catch(error => {
        if (materialContent.get(sheet.materialId) === request) materialContent.delete(sheet.materialId);
        throw error;
    });
    materialContent.set(sheet.materialId, request);
    return request.promise;
}

globalThis.studyMaterialTitle = id => SHEETS.find(sheet => sheet.materialId === id)?.title;
globalThis.studyLegacyMaterialId = title => window.StudyMaterialLinks && legacyMaterialSources().exactTitles.get(title);

function legacyMaterialSources() {
    const sources = window.StudyMaterials.reviewedSources(window.StudyMaterialLinks.legacy);
    for (const [title, owner] of sources.exactTitles) {
        const doc = sanitizeId(title);
        if (SHEETS.some(sheet => sanitizeId(sheet.title) === doc && sheet.materialId !== owner)) {
            sources.byMaterial.set(owner, sources.byMaterial.get(owner).filter(id => id !== doc));
            sources.exactTitles.delete(title);
        }
    }
    return sources;
}

async function migrateMaterialProgress(words, account) {
    if (!words[0]?.materialId || progressLoad.status !== 'ready') return;
    const core = window.StudyMaterials;
    const materialId = words[0].materialId;
    if (progress[materialId]?.epoch) return;
    const ids = legacyMaterialSources().byMaterial.get(materialId) ?? [];
    const sources = ids.filter(id => Object.hasOwn(progress, id));
    if (!sources.length) return;
    const user = currentUser, request = progressLoad.request;
    const collection = db.collection('users').doc(user.uid).collection('progress');
    const buckets = new Map();
    for (const word of words) {
        const id = core.documentId(word);
        if (!buckets.has(id)) buckets.set(id, []);
        buckets.get(id).push(word);
    }
    const audits = [];
    const loaded = sources.map(source => [source, progress[source]]);
    for (const [id, entries] of buckets) {
        if (!isCurrentAccount(account) || !isCurrentProgressRequest(user, request)) return;
        const plan = core.migration(progress[id] ?? {}, entries, loaded);
        if (!Object.keys(plan.writes).length) {
            audits.push(plan.audit);
            continue;
        }
        const ref = collection.doc(id);
        const result = await db.runTransaction(async tx => {
            requireProgressReady(user, request);
            const [shape, state] = await Promise.all([tx.get(ref), tx.get(collection.doc(materialId))]);
            const current = shape.data() ?? {};
            if (state.data()?.epoch) return { data: current, epoch: state.data().epoch };
            const snapshots = await Promise.all(sources.map(source => tx.get(collection.doc(source))));
            requireProgressReady(user, request);
            const fresh = snapshots.map((snapshot, index) => [sources[index], snapshot.data() ?? {}]);
            const { writes, audit } = core.migration(current, entries, fresh);
            if (Object.keys(writes).length) tx.set(ref, writes, { merge: true });
            return { data: { ...current, ...writes }, audit };
        });
        if (!isCurrentProgressRequest(user, request)) return;
        progress[id] = result.data;
        if (result.epoch) { progress[materialId] = { epoch: result.epoch }; return audits; }
        audits.push(result.audit);
    }
    return audits;
}

function showMaterialIssues(issues, words, conflicts = []) {
    const changed = words.filter(word => {
        if (!word.materialId) return false;
        const core = window.StudyMaterials;
        const shard = progress[core.documentId(word)] ?? {};
        return Object.keys(shard).some(key => key.startsWith('id_' + word.id + '_') && key !== core.questionKey(word));
    }).length;
    setText('materialIssues', [
        issues.length && '教材の検査で ' + new Set(issues.map(issue => issue.row)).size + ' 行を除外しました。',
        conflicts.length && '同じ出題文を持つ語義は、四択の誤答候補から除外します。',
        changed && '本文が変わった ' + changed + ' 問は、今回の本文の成績を使います。'
    ].filter(Boolean).join(' '));
}


// ============================================================
// ジャンル一覧表示
// ============================================================

function renderSheetList() {
    if (globalThis.StudyDashboard && document.getElementById('studyMaterialSearch')) {
        globalThis.StudyDashboard.render();
        return;
    }

    const container =
        document.getElementById(
            "sheetList"
        );

    if (!container) {
        return;
    }

    container.innerHTML = "";

    [...learningGenres().filter(sheet => sheet.title !== 'history_flow'), {title:'history_flow'}].forEach(sheet => {

        const button =
            document.createElement(
                "button"
            );

        button.className =
            "sheet-button";

        button.textContent =
            genreLabel(sheet.title);
        if (button.dataset) button.dataset.studyGenre = sheet.title;

        button.onclick =
            () => selectSheet(sheet.title);

        container.appendChild(
            button
        );
    });
}


// ============================================================
// ジャンル選択
// ============================================================

async function loadChoiceDictionary() {
    choiceDictionaryRequest ??= Promise.resolve()
        .then(() => fetch('choice-dictionary.json'))
        .then(response => {
            if (!response.ok) throw Error();
            return response.json();
        })
        .then(data => { choiceDictionary = AttributeTags.dictionary(data); })
        .catch(() => { choiceDictionaryRequest = undefined; });
    await choiceDictionaryRequest;
}

async function selectSheet(sheetName) {
    if (sheetName === 'history_flow') return (window.openUnifiedHistoryFlow ?? window.openHistoryFlow)();
    const account = captureAccountContext();
    const selection = ++sheetSelectionRequest;
    if (sheetName === 'history_questions') return selectHistoryGenre(account, selection);
    const page = pageGeneration;
    vocabularyScope = null;

    selectedSheet =
        sheetName;
    studyWords = [];
    selectedGenreWords = [];
    studyChoicePool = [];
    updateBeginStudyButton();

    try {

        const { words, issues, conflicts } = await readStudyMaterial(sheetName);
        if (!isCurrentAccount(account) || selection !== sheetSelectionRequest || page !== pageGeneration) return;
        await migrateMaterialProgress(words, account);
        await loadChoiceDictionary();
        if (!isCurrentAccount(account) || selection !== sheetSelectionRequest || page !== pageGeneration) return;
        showMaterialIssues(issues, words, conflicts);
        selectedGenreWords = words;
        studyWords = words;

        updateSelectedSheetName();

        updateFormatLabels();

        updateRangeUI();

        updateBeginStudyButton();

        if (studyWords.length === 0) {

            alert(
                "このジャンルには有効な問題がありません。"
            );

            return;
        }

        showPage("settingsPage");

    } catch (error) {

        if (!isCurrentAccount(account) || selection !== sheetSelectionRequest || page !== pageGeneration) return;
        console.error("Google Sheets の問題を取得できませんでした。");

        alert(
            "問題データの読み込みに失敗しました。"
        );
    }
}


// ============================================================
// HTML側のstartStudy()との互換
// ============================================================

async function startStudy() {

    if (selectedSheet) {

        showPage("settingsPage");

        return;
    }

    alert(
        "ジャンルを選択してください。"
    );
}


// ============================================================
// 設定画面のジャンル名
// ============================================================

function updateSelectedSheetName() {

    const elements = [
        document.getElementById(
            "selectedSheetName"
        ),
        document.getElementById(
            "settingsGenre"
        ),
        document.getElementById(
            "currentSheetName"
        )
    ];

    elements.forEach(element => {

        if (element) {
            element.textContent =
                (element.id === 'currentSheetName' ? currentWord?.materialTitle : null) ?? (genreLabel(selectedSheet) || "-");
        }
    });
}


// ============================================================
// 出題設定
// ============================================================

function selectSetting(button) {

    if (!button) {
        return;
    }

    const setting =
        button.dataset.setting;

    const value =
        button.dataset.value;

    if (!setting) {
        return;
    }


    studySettings[setting] =
        value;


    document
        .querySelectorAll(
            `.setting-option[data-setting="${setting}"]`
        )
        .forEach(option => {

            option.classList.toggle("selected", option === button);
            option.setAttribute?.("aria-pressed", String(option === button));
        });


    if (
        setting === "rangeMode"
    ) {

        updateRangeUI();
    }


    saveStudySettings();
    updateActivitySettings();
    updateBeginStudyButton();
}


// ============================================================
// ID範囲入力欄
// ============================================================

function updateRangeUI() {

    const container =
        document.getElementById(
            "idRangeInputs"
        );

    if (!container) {
        return;
    }

    if (
        studySettings.rangeMode === "id"
    ) {

        container.style.display = "";

    } else {

        container.style.display =
            "none";
    }
}


// ============================================================
// 学習開始ボタン
// ============================================================

function updateBeginStudyButton() {
    const conditions = document.getElementById('studyConditions');
    if (conditions && document.querySelector) {
        const names = [];
        for (const option of document.querySelectorAll('#studyAdvanced .setting-option')) {
            const selected = option.classList.contains('selected');
            if (selected && !option.closest('[hidden]')) {
                names.push((option.querySelector('strong') || option).textContent.trim());
            }
        }
        if (selectedSheet === 'history_questions') {
            const scope = document.querySelector('[name=historyScope]:checked');
            names.push(scope?.parentElement.textContent.trim(), document.getElementById('historyOrder').selectedOptions[0]?.text);
            const filters = [...document.querySelectorAll('#historyFilterOptions input:checked')];
            if (filters.length) names.push(filters.length + '件選択');
        } else if (studySettings.rangeMode === 'id') {
            names.push(['startIdInput', 'endIdInput'].map(id => document.getElementById(id).value || '未指定').join('〜'));
        }
        conditions.textContent = names.filter(Boolean).join(' · ');
    }
    if (selectedSheet === 'history_questions') {
        const button = document.getElementById('beginStudyButton');
        if (button) button.disabled = !historyCandidates().length;
        return;
    }

    const button =
        document.getElementById(
            "beginStudyButton"
        );

    if (!button) {
        return;
    }


    let disabled = false;


    if (
        !selectedSheet ||
        !studyWords ||
        studyWords.length === 0
    ) {

        disabled = true;
    }


    if (
        studySettings.rangeMode === "id"
    ) {

        const startInput =
            document.getElementById(
                "startIdInput"
            );

        const endInput =
            document.getElementById(
                "endIdInput"
            );

        const start =
            startInput
                ? Number(startInput.value)
                : NaN;

        const end =
            endInput
                ? Number(endInput.value)
                : NaN;


        if (
            !Number.isFinite(start) ||
            !Number.isFinite(end) ||
            start > end
        ) {

            disabled = true;
        }
    }


    button.disabled =
        disabled;
}


// ============================================================
// 出題形式ラベル
// ============================================================

function directionLabels() {
    const genre = selectedSheet ?? '';
    if (/英単語|英熟語|english|^英語$/i.test(genre)) return ['英 → 日', '日 → 英'];
    if (/古文|古語/.test(genre)) return ['古語 → 現代語', '現代語 → 古語'];
    return ['表面 → 裏面', '裏面 → 表面'];
}

function updateFormatLabels() {
    const [front, back] = directionLabels();
    setText('frontToBackLabel', front);
    setText('backToFrontLabel', back);
}

// ============================================================
// 学習開始
// ============================================================

function beginStudy() {
    if (selectedSheet === 'history_questions') {
        const candidates = historyCandidates();
        if (candidates.length) window.startHistoryQuiz({ questions: candidates,
            count: isSpacedReview() ? candidates.length : studySettings.count,
            order: isSpacedReview() ? 'registered' : document.getElementById('historyOrder')?.value });
        return;
    }
    setText("studySaveStatus", "");
    if (currentUser && !currentUser.isAnonymous &&
        ["weak", "unlearned", "incorrect", "memorizing", "bookmarked", "due", "recommended"].includes(studySettings.mode) &&
        (!['ready', 'cached'].includes(progressLoad.status) || progressLoad.uid !== currentUser.uid)) {
        showProgressLoadStatus("履歴が読み込まれていないため、この学習モードは開始できません。履歴を再読み込みしてください。", true);
        return;
    }

    if (
        !studyWords ||
        studyWords.length === 0
    ) {

        alert(
            "出題できる問題がありません。"
        );

        return;
    }


    let words =
        [...(selectedGenreWords.length ? selectedGenreWords : studyWords)];


    // ========================================================
    // ID範囲指定
    // ========================================================

    if (
        studySettings.rangeMode === "id"
    ) {

        const startInput =
            document.getElementById(
                "startIdInput"
            );

        const endInput =
            document.getElementById(
                "endIdInput"
            );


        const start =
            startInput
                ? Number(startInput.value)
                : NaN;

        const end =
            endInput
                ? Number(endInput.value)
                : NaN;


        if (
            !Number.isFinite(start) ||
            !Number.isFinite(end)
        ) {

            alert(
                "開始IDと終了IDを入力してください。"
            );

            return;
        }


        if (start > end) {

            alert(
                "開始IDは終了ID以下にしてください。"
            );

            return;
        }


        const wordsWithId =
            words.filter(
                word =>
                    Number.isFinite(
                        window.StudyMaterials.rangeId(word.id)
                    )
            );


        if (
            wordsWithId.length === 0
        ) {

            alert(
                "このジャンルにはIDが設定された問題がありません。"
            );

            return;
        }


        words =
            words.filter(word => {
                const id = window.StudyMaterials.rangeId(word.id);
                return id >= start && id <= end;
            });


        if (words.length === 0) {

            alert(
                `ID ${start}～${end} の範囲に問題がありません。`
            );

            return;
        }
    }


    // ========================================================
    // 学習モード
    // ========================================================

    if (
        studySettings.mode === "weak"
    ) {

        words =
            words.filter(word => {

                const p =
                    getWordProgress(word);

                if (
                    !p ||
                    Number(p.total || 0) === 0
                ) {

                    return false;
                }

                return (
                    Number(p.wrong || 0) /
                    Number(p.total || 1)
                    >=
                    0.41
                );
            });


    } else if (
        studySettings.mode === "unlearned"
    ) {

        words =
            words.filter(word => {

                const p =
                    getWordProgress(word);

                return (
                    !p ||
                    (Number(p.total || 0) === 0 && !p.directions?.[studySettings.format]?.memory)
                );
            });
    } else if (studySettings.mode === "memorizing") {
        words = words.filter(word => getWordProgress(word)?.directions?.[studySettings.format]?.memory === 'learning');
    } else if (studySettings.mode === "bookmarked") {
        words = words.filter(word => getWordProgress(word)?.bookmarked);
    } else if (
        studySettings.mode === "incorrect"
    ) {

        words =
            words.filter(word => {

                const p =
                    getWordProgress(word);

                return (
                    p &&
                    Number(p.wrong || 0) > 0
                );
            });
    }


    // ========================================================
    // 問題がない場合
    // ========================================================

    if (words.length === 0) {

        alert(
            "現在の条件に該当する問題がありません。"
        );

        return;
    }


    // ========================================================
    // シャッフル
    // ========================================================

    studyChoicePool = words;
    if (isSpacedReview()) {
        const review = selectSpacedReview(words, studySettings.format, studySettings.mode === 'due');
        if (!review.length) {
            setText('materialIssues', '復習の条件に該当する問題がありません。');
            return;
        }
        launchVocabularySession(review, studySettings.activity);
        return;
    }
    shuffleArray(words);


    // ========================================================
    // 問題数
    // ========================================================

    if (
        studySettings.count !==
        "unlimited"
    ) {

        const count =
            Number(
                studySettings.count
            );

        if (
            Number.isFinite(count)
        ) {

            words =
                words.slice(
                    0,
                    count
                );
        }
    }


    // ========================================================
    // セッション開始
    // ========================================================

    launchVocabularySession(words, studySettings.activity);
}

function launchVocabularySession(words, activity = 'quiz', resume) {
    sessionGeneration++;
    sessionActivity = activity;
    memorySaving = false;
    studyWords = words;
    currentIndex = resume?.index ?? 0;
    currentWord = null;
    sessionResults = resume?.results ?? [];
    sessionCorrect = sessionResults.filter(result => result.correct === true).length;
    sessionAnswered = sessionActivity === 'quiz' ? sessionResults.length : 0;
    startVocabularyCheckpoint(words, activity, resume);
    setText('studySaveStatus', '');
    setText('memorySaveStatus', '');
    showPage('studyPage');
    window.StudyProgress?.start('vocabulary');
    showQuestion();
}

function startVocabularyCheckpoint(words, activity, resume) {
    vocabularyCheckpoint = null;
    const account = captureAccountContext();
    if (!studyWorkspace || !account.uid || !words.every(word => word.materialId)) return;
    const id = resume?.plan.id ?? window.StudyProgressCore.id();
    const steps = resume?.steps ?? words.map((_, index) => index);
    const plan = resume?.plan ?? window.StudyWorkspace.sessionPlan(words, {
        id, activity, title: selectedSheet, scope: vocabularyScope,
        materials: [...new Set(words.map(word => word.materialId))],
        format: studySettings.format, meaningDisplay: studySettings.meaningDisplay
    });
    const ready = resume ? Promise.resolve(true) : studyWorkspace.account(account.uid, state => {
        state.sessions[id] = plan;
        return true;
    }).catch(() => {
        if (isCurrentAccount(account)) setText('studySaveStatus', '端末に中断位置を保存できませんでした。');
        return false;
    });
    vocabularyCheckpoint = { ready, id, steps, account };
}

async function saveVocabularyStep(word, action, result, checkpoint, index) {
    if (!checkpoint) return null;
    if (!await checkpoint.ready || !isCurrentAccount(checkpoint.account)) return null;
    return queueStudyAction(word, action, { id: checkpoint.id, step: checkpoint.steps[index], result }, checkpoint.account);
}

async function clearVocabularyCheckpoint(checkpoint) {
    if (!checkpoint || !await checkpoint.ready) return;
    const { account, id } = checkpoint;
    const state = await studyWorkspace.account(account.uid, stored => {
        delete stored.sessions[id];
        return stored;
    }).catch(() => undefined);
    if (state && isCurrentAccount(account)) adoptWorkspace(state);
}

async function resumeVocabulary(id) {
    const account = captureAccountContext(), page = pageGeneration;
    const snapshot = await studyWorkspace?.account(account.uid).catch(() => undefined);
    const plan = snapshot?.sessions[id];
    if (!plan || !isCurrentAccount(account) || page !== pageGeneration) return;
    if (plan.history) {
        const questions = await window.loadHistoryQuestions().catch(() => undefined);
        if (!isCurrentAccount(account) || page !== pageGeneration) return;
        if (!questions) { setText('workspaceSyncStatus', '世界史の公開問題を読み込めませんでした。'); return; }
        const words = await Promise.all(questions.map(historyCheckpointWord));
        if (!isCurrentAccount(account) || page !== pageGeneration) return;
        const steps = window.StudyWorkspace.restore(plan, words);
        if (steps.index < 0) { setText('workspaceSyncStatus', '再開できる世界史の未回答問題はありません。'); return; }
        selectedSheet = 'history_questions';
        const remaining = steps.entries.slice(steps.index);
        await window.startHistoryQuiz({ questions: remaining.map(entry => entry.word.question), count: remaining.length,
            order: 'registered', resume: { plan, steps: remaining.map(entry => entry.step), offset: steps.index, removed: steps.removed,
                prior: steps.entries.filter(entry => plan.results[entry.step]).map(entry => ({ question: entry.word.question, ...plan.results[entry.step] })) } });
        return;
    }
    if (catalogLoad?.generation === account.generation || plan.materials.some(id => !SHEETS.some(sheet => sheet.materialId === id))) {
        await loadSheets();
        if (!isCurrentAccount(account) || page !== pageGeneration) return;
    }
    const available = await Promise.allSettled(plan.materials.map(materialId => {
        const material = SHEETS.find(item => item.materialId === materialId);
        return material ? readStudyMaterial(material.title, true) : Promise.resolve({ words: [] });
    }));
    if (!isCurrentAccount(account) || page !== pageGeneration) return;
    if (available.some(item => item.status === 'rejected')) {
        setText('workspaceSyncStatus', '中断中の教材を読み込めませんでした。接続を確認して再開してください。');
        return;
    }
    const { entries, index, removed } = window.StudyWorkspace.restore(plan, available.flatMap(item => item.value.words));
    if (index < 0) {
        setText('workspaceSyncStatus', '現在の教材に再開できる未回答の問題はありません。');
        return;
    }
    selectedSheet = globalThis.studyMaterialTitle(plan.materials[0]) ?? plan.title;
    vocabularyScope = plan.scope;
    studySettings = { ...defaultStudySettings, format: plan.format, meaningDisplay: plan.meaningDisplay, activity: plan.activity };
    selectedGenreWords = available.flatMap(item => item.value.words);
    studyChoicePool = selectedGenreWords;
    const results = entries.flatMap(({ word, step }) => Object.hasOwn(plan.results, step)
        ? [{ word, ...plan.results[step] }] : []);
    launchVocabularySession(entries.map(row => row.word), plan.activity,
        { plan, steps: entries.map(row => row.step), index, results });
    if (removed) setText('studySaveStatus', `変更・削除された ${removed} 問を除いて再開しました。`);
}


// ============================================================
// 問題表示
// ============================================================

function showQuestion() {

    if (
        !studyWords ||
        currentIndex >= studyWords.length
    ) {

        finishStudy();

        return;
    }


    const nextWord = studyWords[currentIndex];
    const stage = document.getElementById('studyQuiz');
    if (stage) { stage.hidden = false; stage.classList?.toggle?.('is-memory', sessionActivity === 'memory'); }
    for (const id of ['studyEnd', 'memoryEnd']) {
        const end = document.getElementById(id);
        if (end) end.hidden = true;
    }
    const dock = document.getElementById('memoryDock');
    if (dock) dock.hidden = sessionActivity !== 'memory';
    if (sessionActivity === 'memory') {
        currentWord = nextWord;
        updateStudyBookmark();
        showMemoryCard();
        return;
    }
    const memoryBack = document.getElementById('memoryBack');
    if (memoryBack) { memoryBack.hidden = true; memoryBack.textContent = ''; }

    if (nextWord !== currentWord) {
        currentWord = nextWord;
        currentDisplayMeaning =
            studySettings.meaningDisplay === "hard"
                ? pickDisplayMeaning(currentWord.back)
                : currentWord.back;
        currentChoiceMeanings = new Map([
            [currentWord, currentDisplayMeaning]
        ]);
    }
    updateStudyBookmark();
    window.StudyProgress?.present({ kind: 'quiz', subject: vocabularySubject(currentWord),
        material: currentWord.materialTitle ?? selectedSheet, genre: currentWord.materialTitle ?? selectedSheet,
        materialId: currentWord.materialId, format: studySettings.format === 'frontToBack' ? '選択（表→裏）' : '選択（裏→表）' });


    updateSelectedSheetName();

    updateStudyQuestionType();


    document.body?.classList.add('study-active');
    const scroll = stage?.querySelector?.('.study-scroll');
    if (scroll) scroll.scrollTop = 0;
    const label = document.getElementById('question');
    label?.classList?.toggle('is-long-prompt', (studySettings.format === 'frontToBack' ? currentWord.front : currentDisplayMeaning).length > 30);

    // --------------------------------------------------------
    // 問題文
    // --------------------------------------------------------

    const question =
        document.getElementById(
            "question"
        );

    if (question) {

        question.textContent =
            studySettings.format ===
            "frontToBack"
                ? currentWord.front
                : currentDisplayMeaning;
    }


    // --------------------------------------------------------
    // 選択肢
    // --------------------------------------------------------

    const container =
        document.getElementById(
            "choices"
        );

    if (!container) {
        return;
    }

    container.innerHTML = "";


    const choices =
        buildAnswerChoices(
            currentWord,
            studyChoicePool.length ? studyChoicePool : studyWords,
            studySettings.format,
            studySettings.meaningDisplay === "hard"
                ? currentDisplayMeaning
                : undefined,
            studySettings.meaningDisplay === "hard"
                ? currentChoiceMeanings
                : undefined,
            choiceDictionary, undefined, selectedGenreWords
        );

    window.StudyUI?.choices(container, choices);
    if (choices.length < 2) {
        const result =
            document.getElementById("result");
        const nextButton =
            document.getElementById("nextButton");

        if (result) {
            result.textContent =
                "誤答候補が不足しているため、この問題をスキップしてください。";
            result.className = "";
        }

        if (nextButton) {
            nextButton.style.display = "";
            nextButton.disabled = false;
        }

        updateSessionInfo();
        return;
    }


    shuffleArray(
        choices
    );


    choices.forEach(
        answer => {
            const account = captureAccountContext();
            const displayedWord = currentWord;

            const button =
                document.createElement(
                    "button"
                );

            button.className =
                "choice";

            button.textContent =
                answer;

            button.onclick = () => {
                if (isCurrentAccount(account) && currentWord === displayedWord) {
                    answerQuestion(
                        answer,
                        button
                    );
                }
            };

            container.appendChild(
                button
            );
        }
    );

    // --------------------------------------------------------
    // 結果表示
    // --------------------------------------------------------

    const result =
        document.getElementById(
            "result"
        );

    if (result) {

        result.textContent =
            "";

        result.className =
            "";

        if (choices.length < 4) {
            result.textContent =
                `意味が重複・酷似する候補を除いたため、${choices.length}択です。`;
        }
    }


    const nextButton =
        document.getElementById(
            "nextButton"
        );

    if (nextButton) {
        nextButton.style.display = "";
        nextButton.disabled = true;
        nextButton.textContent = currentIndex + 1 === studyWords.length ? "結果を見る" : "次の問題";
    }


    updateSessionInfo();
}


function showMemoryCard() {
    const direct = studySettings.format === 'frontToBack';
    const title = currentWord.materialTitle ?? selectedSheet;
    updateSelectedSheetName();
    updateStudyQuestionType();
    setText('question', direct ? currentWord.front : currentWord.back);
    setText('result', '');
    setText('memoryBack', direct ? currentWord.back : currentWord.front);
    setMemoryReveal(false);
    document.body?.classList.add('study-active');
    const scroll = document.getElementById('studyQuiz')?.querySelector?.('.study-scroll');
    if (scroll) scroll.scrollTop = 0;
    window.StudyProgress?.present({ kind: 'memory', subject: vocabularySubject(currentWord),
        material: title, genre: title, materialId: currentWord.materialId,
        format: direct ? '暗記（表→裏）' : '暗記（裏→表）' });
    updateSessionInfo();
}

function setMemoryReveal(revealed) {
    memoryRevealed = revealed;
    const answer = document.getElementById('memoryBack');
    if (answer) answer.hidden = !revealed;
    const reveal = document.getElementById('memoryReveal');
    if (reveal) {
        reveal.textContent = revealed ? '答えを隠す' : '答えを表示';
        reveal.setAttribute('aria-expanded', String(revealed));
    }
    for (const id of ['memoryAgain', 'memoryKnown']) {
        const button = document.getElementById(id);
        if (button) button.disabled = !revealed;
    }
}

function toggleMemoryAnswer() {
    if (sessionActivity === 'memory' && currentWord && !memorySaving) setMemoryReveal(!memoryRevealed);
}

function vocabularySubject(word) {
    const title = word.materialTitle ?? selectedSheet;
    return globalThis.StudyDashboard?.subject(word.materialId, title) ?? window.StudyProgressCore.vocabulary(title);
}

function updateStudyBookmark() {
    const button = document.getElementById('studyBookmark');
    if (!button) return;
    button.hidden = !currentWord?.materialId || !currentUser || currentUser.isAnonymous;
    const saved = Boolean(getWordProgress(currentWord)?.bookmarked);
    button.textContent = saved ? '★' : '☆';
    button.setAttribute?.('aria-pressed', String(saved));
}

async function toggleStudyBookmark(word) {
    const account = captureAccountContext();
    if (!word?.materialId || !currentUser || currentUser.isAnonymous) return;
    const saved = Boolean(getWordProgress(word)?.bookmarked);
    try {
        await queueStudyAction(word, { type: 'bookmark', bookmarked: !saved, at: Date.now() });
    } catch {
        if (isCurrentAccount(account)) {
            setText('studySaveStatus', 'ブックマークを端末に保存できませんでした。');
            setText('workspaceSyncStatus', 'ブックマークを端末に保存できませんでした。');
        }
    }
}

async function toggleCurrentStudyBookmark() {
    await toggleStudyBookmark(currentWord);
    updateStudyBookmark();
}

async function assessMemory(remembered) {
    if (sessionActivity !== 'memory' || !memoryRevealed || !currentWord) return;
    const word = currentWord, direction = studySettings.format, generation = sessionGeneration;
    const account = captureAccountContext(), at = Date.now(), index = currentIndex;
    setMemoryReveal(false);
    memorySaving = true;
    try {
        const saved = await saveVocabularyStep(word, { type: 'memory', direction, remembered, at },
            { remembered }, vocabularyCheckpoint, index);
        if (!isCurrentAccount(account) || generation !== sessionGeneration) return;
        if (saved === false) { setText('studySaveStatus', 'この問題は別のタブで処理済みです。'); return; }
        sessionResults.push({ word, remembered });
        window.StudyProgress?.grade();
        nextQuestion();
        if (saved === null) await recordMemorization(word, direction, remembered, at);
    } catch {
        if (isCurrentAccount(account) && generation === sessionGeneration) {
            setText('studySaveStatus', '暗記状態を保存できませんでした。');
            setText('memorySaveStatus', '暗記状態を保存できませんでした。');
        }
    } finally {
        if (generation === sessionGeneration) memorySaving = false;
    }
}

function continueMemory(action) {
    if (sessionActivity !== 'memory') return;
    const words = action === 'missed' ? sessionResults.filter(row => !row.remembered).map(row => row.word) : studyWords;
    if (words.length) launchVocabularySession(words, action === 'quiz' ? 'quiz' : 'memory');
}

function pickDisplayMeaning(value, random = Math.random) {

    const original = String(value ?? "");

    if (!hasMeaningDelimiter(original)) {
        return original;
    }

    const meanings = splitMeaningCandidates(original);

    if (meanings.length === 0) {
        return "";
    }

    if (meanings.length === 1) {
        return meanings[0];
    }

    const index = Math.min(
        meanings.length - 1,
        Math.floor(random() * meanings.length)
    );

    return meanings[index];
}


function hasMeaningDelimiter(value) {

    const text = String(value ?? "");
    let bracketDepth = 0;

    for (const character of text) {
        if (character === "〔") {
            bracketDepth++;
        } else if (character === "〕" && bracketDepth > 0) {
            bracketDepth--;
        } else if (character === "／" && bracketDepth === 0) {
            return true;
        }
    }

    return false;
}


function splitMeaningCandidates(value) {

    const text = String(value ?? "");
    if (text.includes("／") && typeof AttributeTags !== 'undefined' &&
        AttributeTags.numericFormat(text)?.kind === 'fraction') return [text.trim()];
    const meanings = [];
    let start = 0;
    let bracketDepth = 0;

    for (let index = 0; index < text.length; index++) {
        if (text[index] === "〔") {
            bracketDepth++;
        } else if (text[index] === "〕" && bracketDepth > 0) {
            bracketDepth--;
        } else if (text[index] === "／" && bracketDepth === 0) {
            meanings.push(text.slice(start, index).trim());
            start = index + 1;
        }
    }

    meanings.push(text.slice(start).trim());
    return meanings.filter(Boolean);
}


function isCorrectMeaning(selectedAnswer, originalMeaning) {

    return splitMeaningCandidates(originalMeaning)
        .includes(String(selectedAnswer ?? "").trim());
}


function normalizeChoiceText(value) {

    return String(value ?? "")
        .normalize("NFKC")
        .trim()
        .toLowerCase()
        .replace(/\s+/g, " ");
}


function choiceTextSimilarity(left, right) {

    const a = [...normalizeChoiceText(left)];
    const b = [...normalizeChoiceText(right)];

    if (!a.length || !b.length) {
        return 0;
    }

    const previous = Array.from(
        { length: b.length + 1 },
        (_, index) => index
    );

    for (let i = 1; i <= a.length; i++) {
        let diagonal = previous[0];
        previous[0] = i;

        for (let j = 1; j <= b.length; j++) {
            const above = previous[j];
            previous[j] = Math.min(
                previous[j] + 1,
                previous[j - 1] + 1,
                diagonal + (a[i - 1] === b[j - 1] ? 0 : 1)
            );
            diagonal = above;
        }
    }

    return 1 - previous[b.length] / Math.max(a.length, b.length);
}


function meaningKeys(value, split, aliases) {
    const forms = split ? [value, ...splitMeaningCandidates(value)] : [value];
    const keys = forms.map(normalizeChoiceText).filter(Boolean);
    return new Set(keys.map(key => aliases?.get(key) ?? key));
}

function sharesMeaning(keys, other) {
    return [...keys].some(key => other.has(key));
}

function buildAnswerChoices(
    current,
    words,
    format,
    displayedCorrectMeaning,
    displayedMeanings,
    dictionary = choiceDictionary,
    diagnostics,
    knownPrompts = words
) {
    const reject = reason => {
        if (diagnostics) diagnostics.rejected[reason] = (diagnostics.rejected[reason] ?? 0) + 1;
        return null;
    };
    const frontToBack = format === "frontToBack";
    const answerSide = frontToBack ? "back" : "front";
    const questionSide = frontToBack ? "front" : "back";
    const tagSide = answerSide + "_tags";
    const originalCorrectAnswer = current[answerSide];
    const correctAnswer = frontToBack && displayedCorrectMeaning !== undefined
        ? displayedCorrectMeaning
        : originalCorrectAnswer;
    const targetQuestion = current[questionSide];
    const normalizedCorrect = normalizeChoiceText(originalCorrectAnswer);
    const normalizedQuestion = normalizeChoiceText(targetQuestion);
    if (!normalizedCorrect || !normalizeChoiceText(correctAnswer)) {
        reject('empty_target');
        return [];
    }

    const aliases = dictionary?.aliases;
    const correctKeys = meaningKeys(originalCorrectAnswer, frontToBack, aliases);
    const questionKeys = meaningKeys(targetQuestion, !frontToBack, aliases);
    for (const other of knownPrompts) {
        if (other === current || (current.materialId && other.materialId !== current.materialId)) continue;
        if (normalizeChoiceText(other[questionSide]) !== normalizedQuestion) continue;
        for (const key of meaningKeys(other[answerSide], frontToBack, aliases)) correctKeys.add(key);
    }
    let tags = [];
    if (current[tagSide]) {
        try { tags = AttributeTags.parse(current[tagSide]); }
        catch {
            reject('invalid_target_tags');
            return [correctAnswer];
        }
    }
    const numeric = tags.some(tag => tag.startsWith("number/"));
    const correctNumber = numeric ? AttributeTags.numericFormat(correctAnswer) : null;
    if (numeric && !correctNumber) {
        reject('target_numeric_unparsed');
        return [correctAnswer];
    }

    const exact = [], fillers = [], broader = [];
    const eligible = (answer, original, otherSide) => {
        const normalizedAnswer = normalizeChoiceText(answer);
        const keys = meaningKeys(original, frontToBack, aliases);
        if (!normalizedAnswer) return reject('empty_candidate');
        if (sharesMeaning(keys, correctKeys) || sharesMeaning(keys, questionKeys)) return reject('answer_or_alias');
        const number = correctNumber ? AttributeTags.numericFormat(answer) : null;
        if (correctNumber) {
            const mismatch = AttributeTags.numericMismatch(correctNumber, number);
            if (mismatch) return reject(mismatch);
            keys.add('number:' + number.value);
        } else if (choiceTextSimilarity(normalizedCorrect, normalizedAnswer) >= 0.82) {
            return reject('answer_similarity');
        }

        if (otherSide !== undefined) {
            const otherKeys = meaningKeys(otherSide, !frontToBack, aliases);
            if (sharesMeaning(otherKeys, correctKeys) || sharesMeaning(otherKeys, questionKeys) ||
                choiceTextSimilarity(normalizedQuestion, otherSide) >= 0.82) return reject('related_prompt');
        }
        return { keys, number };
    };

    if (correctNumber?.requiresReview) reject('registered_source_review');
    for (const word of correctNumber?.requiresReview ? [] : words) {
        if (word === current) continue;
        let tagRank = 0;
        let sameTag = false;
        if (tags.length) {
            try {
                tagRank = AttributeTags.rank(current[tagSide], word[tagSide]);
                sameTag = AttributeTags.parse(word[tagSide]).some(tag => tags.includes(tag));
            } catch { reject('invalid_candidate_tags'); continue; }
            if (tagRank < 0) { reject('attribute_mismatch'); continue; }
        }

        let answer = word[answerSide];
        if (frontToBack && displayedMeanings) {
            if (!displayedMeanings.has(word)) displayedMeanings.set(word, pickDisplayMeaning(answer));
            answer = displayedMeanings.get(word);
        }
        const candidate = eligible(answer, word[answerSide], word[questionSide]);
        if (!candidate) continue;

        (sameTag || !tags.length ? exact : broader).push({
            answer, ...candidate,
            score: tagRank * 10 + Math.max(
                choiceTextSimilarity(targetQuestion, word[questionSide]),
                choiceTextSimilarity(correctAnswer, answer)
            )
        });
    }

    const japanese = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
    if (dictionary) for (const tag of tags) {
        if (numeric && !tag.startsWith("number/")) continue;
        // Numeric dictionary choices require an exact match to the reviewed card.
        const entries = numeric
            ? dictionary.reviewedNumeric?.get(AttributeTags.numericReviewKey(tag, targetQuestion, originalCorrectAnswer))
            : dictionary.tags.get(tag);
        for (const answer of entries ?? []) {
            // A tag may be used on either side of a bilingual card.
            if (japanese.test(answer) !== japanese.test(correctAnswer)) { reject('dictionary_script'); continue; }
            const candidate = eligible(answer, answer);
            if (candidate) fillers.push({ answer, ...candidate, score: 0 });
        }
    }

    const choices = [correctAnswer];
    const used = new Set(correctKeys);
    const selectedNumbers = [];
    const pools = { exact, dictionary: fillers, broader };
    if (diagnostics) diagnostics.eligible = Object.fromEntries(
        Object.entries(pools).map(([source, pool]) => [source, pool.length])
    );
    for (const [source, pool] of Object.entries(pools)) {
        shuffleArray(pool);
        pool.sort((a, b) => b.score - a.score);
        for (const candidate of pool) {
            if (choices.length === 4) return choices;
            if (sharesMeaning(candidate.keys, used)) { reject('selected_duplicate_or_alias'); continue; }
            if (candidate.number && selectedNumbers.some(number => AttributeTags.numericMismatch(number, candidate.number))) {
                reject('selected_numeric_overlap');
                continue;
            }
            choices.push(candidate.answer);
            if (diagnostics) diagnostics.selected.push(source);
            if (candidate.number) selectedNumbers.push(candidate.number);
            for (const key of candidate.keys) used.add(key);
        }
    }
    return choices;
}


// ============================================================
// 問題形式表示
// ============================================================

function updateStudyQuestionType() {
    setText('questionType', directionLabels()[studySettings.format === 'frontToBack' ? 0 : 1]);
}

// ============================================================
// 回答
// ============================================================

async function answerQuestion(
    selectedAnswer,
    clickedButton
) {
    const account = captureAccountContext();

    if (!currentWord) {
        return;
    }


    const buttons =
        document.querySelectorAll(
            "#choices .choice"
        );


    // 二重回答防止
    if (
        [...buttons].some(
            button =>
                button.disabled
        )
    ) {

        return;
    }


    buttons.forEach(
        button => {
            button.disabled = true;
        }
    );


    const correctAnswer =
        studySettings.format ===
        "frontToBack"
            ? currentWord.back
            : currentWord.front;


    const isCorrect =
        studySettings.format === "frontToBack" &&
        studySettings.meaningDisplay === "hard"
            ? isCorrectMeaning(selectedAnswer, currentWord.back)
            : selectedAnswer === correctAnswer;


    // --------------------------------------------------------
    // 集計
    // --------------------------------------------------------

    const checkpoint = vocabularyCheckpoint, index = currentIndex, word = currentWord;
    const at = Date.now(), direction = studySettings.format, sheetName = selectedSheet;
    sessionAnswered++;
    if (!checkpoint) window.StudyProgress?.grade(isCorrect);


    if (isCorrect) {
        sessionCorrect++;
    }


    sessionResults.push({
        word: currentWord,
        correct: isCorrect
    });


    // --------------------------------------------------------
    // 選択肢表示
    // --------------------------------------------------------

    if (clickedButton) {
        clickedButton.classList.add("quiz-selected");

        clickedButton.classList.add(
            isCorrect
                ? "correct"
                : "incorrect"
        );
    }


    // 正解を強調
    buttons.forEach(
        button => {

            const isDisplayedCorrectMeaning =
                studySettings.format === "frontToBack" &&
                studySettings.meaningDisplay === "hard"
                    ? isCorrectMeaning(button.textContent, currentWord.back)
                    : button.textContent === correctAnswer;

            if (isDisplayedCorrectMeaning) {

                button.classList.add(
                    "correct"
                );
            }
        }
    );


    // --------------------------------------------------------
    // 結果表示
    // --------------------------------------------------------

    const result =
        document.getElementById(
            "result"
        );

    if (result) {

        if (isCorrect) {

            result.textContent =
                studySettings.meaningDisplay === "hard" &&
                splitMeaningCandidates(currentWord.back).length > 1
                    ? `正解！ 意味：${currentWord.back}`
                    : "正解！";

            result.className =
                "correct";

        } else {

            result.textContent =
                `不正解　正解：${correctAnswer}`;

            result.className =
                "incorrect";
        }
    }


    // --------------------------------------------------------
    // 次へボタン
    // --------------------------------------------------------

    const nextButton =
        document.getElementById(
            "nextButton"
        );

    if (nextButton) nextButton.disabled = Boolean(checkpoint);

    updateSessionInfo();
    const scroll = result?.closest?.(".study-scroll");
    if (scroll) scroll.scrollTop = result.offsetTop - scroll.offsetTop;

    // --------------------------------------------------------
    // Firestore保存
    // --------------------------------------------------------

    try {
        const saved = checkpoint ? await saveVocabularyStep(word, { type: 'quiz', direction, correct: isCorrect, at },
            { correct: isCorrect }, checkpoint, index) : null;
        if (!isCurrentAccount(account)) return;
        if (checkpoint && vocabularyCheckpoint === checkpoint && currentIndex === index) {
            if (saved !== false) window.StudyProgress?.grade(isCorrect);
            else setText('studySaveStatus', 'この問題は別のタブで処理済みです。');
        }
        if (saved === null) await recordAnswer(word, isCorrect, sheetName, direction, at);
    } catch (error) {

        if (!isCurrentAccount(account)) return;
        console.error("recordAnswer error.");
        setText("studySaveStatus", "履歴を保存できませんでした。今回の成績は画面で確認できます。未保存の回答は自動再送されません。");
    } finally {
        if (checkpoint && isCurrentAccount(account) && vocabularyCheckpoint === checkpoint && currentIndex === index && nextButton) {
            nextButton.disabled = false;
        }
    }


    if (isCurrentAccount(account)) updateSessionInfo();
}


// ============================================================
// 次の問題
// ============================================================

function nextQuestion() {
    const checkpoint = vocabularyCheckpoint;
    const step = checkpoint?.steps[currentIndex];
    if (checkpoint && Number.isInteger(step)) {
        void checkpoint.ready.then(ready => ready && studyWorkspace.account(checkpoint.account.uid, stored => {
            window.StudyWorkspace.advance(stored, checkpoint.id, step + 1);
        })).catch(() => {});
    }
    currentIndex++;

    if (
        currentIndex >=
        studyWords.length
    ) {

        finishStudy();

        return;
    }


    showQuestion();
}


// ============================================================
// セッション情報
// ============================================================

function updateSessionInfo() {
    const meter = document.getElementById('studyProgressBar');
    if (meter) {
        meter.max = studyWords.length || 1;
        meter.value = Math.min(currentIndex + 1, studyWords.length);
    }

    const progressElement =
        document.getElementById(
            "sessionProgress"
        );

    if (progressElement) {

        progressElement.textContent =
            `${Math.min(
                currentIndex + 1,
                studyWords.length
            )} / ${studyWords.length}`;
    }


    const accuracyElement =
        document.getElementById(
            "sessionAccuracy"
        );

    if (accuracyElement) {
        if (sessionActivity === 'memory') {
            accuracyElement.textContent = '確認 ' + sessionResults.length + '問';
            return;
        }
        const accuracy =
            sessionAnswered > 0
                ? Math.round(
                    sessionCorrect /
                    sessionAnswered *
                    100
                )
                : 0;

        accuracyElement.textContent =
            `正答率 ${accuracy}%`;
    }
}


// ============================================================
// 学習終了
// ============================================================

function finishStudy() {
    window.StudyProgress?.finish();
    void clearVocabularyCheckpoint(vocabularyCheckpoint);
    vocabularyCheckpoint = null;
    const quiz = document.getElementById('studyQuiz');
    const end = document.getElementById('studyEnd');
    if (quiz) quiz.hidden = true;
    document.body?.classList.remove('study-active');
    if (sessionActivity === 'memory') {
        const memoryEnd = document.getElementById('memoryEnd');
        if (memoryEnd) memoryEnd.hidden = false;
        const missed = sessionResults.filter(row => !row.remembered).length;
        setText('memorySummary', '確認 ' + sessionResults.length + '問 ／ まだ覚えていない ' + missed + '問');
        const review = document.getElementById('memoryReview');
        if (review) review.disabled = !missed;
        return;
    }
    if (end) end.hidden = false;
    const mistakes = sessionResults.filter(result => !result.correct).map(({ word }) =>
        studySettings.format === 'frontToBack' ? { prompt: word.front, answer: word.back } : { prompt: word.back, answer: word.front });
    const reviewButton = document.getElementById('reviewButton');
    if (reviewButton) {
        reviewButton.hidden = !mistakes.length;
        reviewButton.textContent = `間違えた${mistakes.length}問を復習する`;
    }
    window.StudyUI?.result(document.getElementById('studyResultSummary'),
        { correct: sessionCorrect, total: sessionAnswered, mistakes });
    updateSessionInfo();
}


// ============================================================
// 間違えた問題を復習
// ============================================================

function startWrongReview() {

    const wrongWords =
        sessionResults
            .filter(
                result =>
                    !result.correct
            )
            .map(
                result =>
                    result.word
            );


    if (
        wrongWords.length === 0
    ) {

        alert(
            "間違えた問題はありません。"
        );

        return;
    }


    shuffleArray(wrongWords);
    launchVocabularySession(wrongWords);
}


// ============================================================
// 設定変更
// ============================================================

function backToSheetSelection() {

    showPage("sheetPage");
}


// ============================================================
// ジャンル変更
// ============================================================

function changeStudySheet() {

    selectedSheet = null;
    studyWords = [];
    selectedGenreWords = [];
    studyChoicePool = [];

    showPage("sheetPage");
}


// ============================================================
// Firestore：進捗読み込み
// ============================================================

async function loadProgress() {
    const user = currentUser;
    if (!user || user.isAnonymous) {
        if (progressLoad.uid !== (user?.uid || null) || progressLoad.status !== "disabled") resetProgressLoad(user);
        return false;
    }
    if (progressLoad.uid !== user.uid) resetProgressLoad(user);
    const displayedSheet = progressViewContext?.sheetName;
    clearProgressView(true);
    const request = ++progressLoad.request;
    progressLoad.status = "loading";
    showProgressLoadStatus("履歴を読み込んでいます。読み込みが完了するまで履歴の保存を停止します。", false);
    try {
        const snapshot = await db.collection("users").doc(user.uid)
            .collection("progress").get({ source: "server" });
        if (!isCurrentProgressRequest(user, request)) return false;
        const loaded = Object.create(null);
        snapshot.forEach(doc => { loaded[doc.id] = doc.data() || {}; });
        progress = loaded;
        if (workspaceState) adoptWorkspace(workspaceState);
        progressLoad.status = "ready";
        if (studyWorkspace) void studyWorkspace.account(user.uid, state => {
            state.snapshot = JSON.parse(JSON.stringify(loaded));
        }).catch(() => {});
        void globalThis.StudyDashboard?.refresh();
        showProgressLoadStatus("", false);
        if (selectedSheet === 'history_questions') updateBeginStudyButton();
        if (document.getElementById("progressPage")?.style.display === "") {
            loadProgressSheetList();
            if (displayedSheet) await renderProgress(displayedSheet);
        }
        return isCurrentProgressRequest(user, request);
    } catch (error) {
        if (!isCurrentProgressRequest(user, request)) return false;
        if (workspaceState?.snapshot) {
            progress = Object.assign(Object.create(null), workspaceState.snapshot);
            adoptWorkspace(workspaceState);
            progressLoad.status = 'cached';
            showProgressLoadStatus('端末の履歴を表示しています。再接続後に同期します。', true);
            void globalThis.StudyDashboard?.refresh();
            return true;
        }
        progressLoad.status = "error";
        showProgressLoadStatus("履歴を読み込めませんでした。既存の記録を保護するため履歴の保存を停止しています。再読み込みしてください。", true);
        return false;
    }
}

function resetProgressLoad(user) {
    accountGeneration += 1;
    clearAccountViews();
    workspaceState = undefined;
    workspacePending = new Map();
    if (workspaceRetry !== undefined) clearTimeout(workspaceRetry);
    workspaceRetryDelay = 5000;
    progress = {};
    globalThis.StudyDashboard?.accountChanged();
    globalThis.clearStudyChronicle?.();
    progressLoad = {
        status: user && !user.isAnonymous ? "idle" : "disabled",
        uid: user?.uid || null,
        request: progressLoad.request + 1
    };
    showProgressLoadStatus("", false);
}

function captureAccountContext() {
    return { uid: currentUser?.uid || null, generation: accountGeneration };
}

async function handleAuthStateChanged(user) {
    const keepPreview = accountGeneration === 0 &&
        document.getElementById("flowV2Page")?.style?.display === "";
    window.StudyProgress?.attach(db, user);
    currentUser = user;
    resetProgressLoad(user);
    const account = captureAccountContext();
    updateHeader();
    if (!keepPreview) showPage(user ? "sheetPage" : "homePage");
    const initialPage = pageGeneration;
    if (!user) {
        hideNavigation();
        return;
    }
    showNavigation();
    const cached = await studyWorkspace?.account(account.uid).catch(() => undefined);
    if (!isCurrentAccount(account)) return;
    adoptWorkspace(cached);
    await loadSheets();
    if (!isCurrentAccount(account)) return;
    await loadProgress();
    void flushStudyActions();
    if (!isCurrentAccount(account)) return;
    if (!keepPreview && pageGeneration === initialPage) {
        renderSheetList();
        void globalThis.StudyDashboard?.refresh();
    }
}

function isCurrentAccount(account) {
    return account.uid === (currentUser?.uid || null) && account.generation === accountGeneration;
}

function clearProgressView(clearGenres = false) {
    progressRenderRequest += 1;
    progressViewContext = null;
    if (typeof window !== "undefined") window.currentProgressWords = [];
    if (clearGenres) {
        setText("progressSheetList", "");
        setText("legacyVocabularyProgressList", "");
        const archive = document.getElementById("legacyVocabularyProgress");
        if (archive) {
            archive.open = false;
            archive.hidden = true;
        }
    }
    for (const id of ["wordProgressList", "progressSheetName", "totalQuestions",
        "overallAccuracy", "currentStreak", "bestStreak", "bucket0", "bucket1", "bucket2", "bucket3", "bucket4", "bucket5"]) {
        setText(id, "");
    }
}

function clearAccountViews() {
    historyQuestions = [];
    studySettings = { ...defaultStudySettings };
    vocabularySettingsSnapshot = null;
    historySettingsSnapshot = { mode: 'normal', count: '10' };
    settingsUseHistory = false;
    currentSettingsGenre = null;
    vocabularyScope = null;
    vocabularyCheckpoint = null;
    sessionActivity = 'quiz';
    sessionGeneration++;
    memoryRevealed = false;
    sheetSelectionRequest += 1;
    clearProgressView(true);
    studyWords = [];
    selectedGenreWords = [];
    studyChoicePool = [];
    currentIndex = 0;
    currentWord = null;
    currentDisplayMeaning = "";
    currentChoiceMeanings = new Map();
    sessionResults = [];
    sessionCorrect = 0;
    sessionAnswered = 0;
    for (const id of ["choices", "question", "result", "studySaveStatus", "sessionProgress", "sessionAccuracy",
        "studyResultSummary"]) setText(id, "");
    const nextButton = document.getElementById("nextButton");
    if (nextButton) nextButton.disabled = true;
    for (const id of ["reviewButton", "studyEnd"]) {
        const item = document.getElementById(id);
        if (item) item.hidden = true;
    }
    if (typeof window !== "undefined" && typeof window.resetHistoryQuiz === "function") window.resetHistoryQuiz();
}

function isCurrentProgressView(view) {
    return currentUser && isCurrentAccount(view.account) && progressLoad.request === view.loadRequest &&
        (view.pageGeneration === undefined || view.pageGeneration === pageGeneration) &&
        progressRenderRequest === view.renderRequest &&
        (currentUser.isAnonymous || (progressLoad.status === "ready" && progressLoad.uid === currentUser.uid));
}

function isCurrentProgressRequest(user, request) {
    return currentUser?.uid === user.uid && !currentUser.isAnonymous &&
        progressLoad.uid === user.uid && progressLoad.request === request;
}

function showProgressLoadStatus(message, retry) {
    setText("progressLoadStatus", message);
    const button = document.getElementById("retryProgressLoad");
    if (button) button.hidden = !retry;
}

function requireProgressReady(user, request) {
    if (!isCurrentProgressRequest(user, request) || progressLoad.status !== "ready") {
        if (currentUser?.uid === user.uid && !currentUser.isAnonymous && progressLoad.status === "idle") {
            showProgressLoadStatus("履歴が読み込まれていないため保存できません。履歴を再読み込みしてください。", true);
        }
        throw new Error("Progress is not ready for this account.");
    }
}

function progressCount(value) {
    const count = Number(value ?? 0);
    if (!Number.isSafeInteger(count) || count < 0 || count >= Number.MAX_SAFE_INTEGER) {
        throw new Error("Invalid progress count; refusing to overwrite it.");
    }
    return count;
}

// ============================================================
// Firestore：ジャンルID
// ============================================================

function sanitizeId(value) {

    return String(value)
        .replace(
            /[\/\\?#\[\]\.\s]+/g,
            "_"
        )
        .slice(
            0,
            120
        );
}


function getProgressDocumentId(
    sheetName
) {

    return sanitizeId(
        sheetName
    );
}


// ============================================================
// 単語キー
// ============================================================

function getWordKey(word) {
    if (word?.historyId) return `history_${word.historyId}`;
    if (word?.materialId) return window.StudyMaterials.questionKey(word);

    // IDがある場合はIDを使用
    if (
        word &&
        Number.isFinite(
            word.id
        )
    ) {

        return `id_${word.id}`;
    }


    // IDがない場合
    return `front_${String(
        word?.front || ""
    )}`;
}


// ============================================================
// 単語の進捗取得
// ============================================================

function progressDocumentForWord(word, sheetName) {
    return word?.materialId ? window.StudyMaterials.documentId(word) : getProgressDocumentId(sheetName);
}

function getWordProgress(word, sheetName = selectedSheet) {

    if (!word || (!word.materialId && !sheetName)) {

        return null;
    }


    const sheetProgress = progress[progressDocumentForWord(word, sheetName)];
    const entry = sheetProgress?.[getWordKey(word)];
    if (!word.materialId && !word.historyId) return entry ?? null;
    const epoch = progressEpoch(word);
    const actions = workspacePending.get(actionKey(word)) ?? [];
    let visible = (entry?.epoch ?? 0) === epoch ? entry : undefined;
    for (const action of actions) {
        if (action.epoch === epoch) visible = applyStudyAction(visible ?? {}, action, epoch);
    }
    return visible ?? null;
}


// ============================================================
// 回答をFirestoreに保存
// ============================================================

async function recordMemorization(word, direction, remembered, at) {
    if (!word.materialId || !['frontToBack', 'backToFront'].includes(direction)) return false;
    return updateWordProgress(word, word.materialTitle, (current, epoch) => {
        const before = current.directions?.[direction] ?? {};
        if (before.assessedAt > at) return current;
        const state = window.StudySRS?.assess(before, remembered, at) ??
            { ...before, memory: remembered ? 'known' : 'learning', assessedAt: at };
        return {
            correct: 0, wrong: 0, total: 0, ...current, epoch, id: word.id,
            front: word.front, back: word.back, contentVersion: word.contentVersion,
            directions: { ...current.directions, [direction]: state }
        };
    });
}

async function recordAnswer(word, isCorrect, sheetName = selectedSheet, direction, at = Date.now()) {
    return updateWordProgress(word, sheetName, (current, epoch) => {
        const srs = globalThis.StudySRS;
        const byDirection = word.historyId && (current.front !== word.front || current.back !== word.back)
            ? {} : current.directions;
        const directions = srs?.directions.includes(direction)
            ? { ...byDirection, [direction]: srs.exercise(byDirection?.[direction], isCorrect, at) } : undefined;
        return {
            ...(word.materialId ? current : {}),
            correct: progressCount(current.correct) + Number(isCorrect),
            wrong: progressCount(current.wrong) + Number(!isCorrect),
            total: progressCount(current.total) + 1,
            front: word.front,
            back: word.back,
            id: Number.isFinite(word.id) ? word.id : null,
            lastAnswered: firebase.firestore.FieldValue.serverTimestamp(),
            ...(word.contentVersion ? { contentVersion: word.contentVersion } : {}),
            ...(word.materialId || epoch ? { epoch } : {}),
            ...(directions ? { directions } : {})
        };
    });
}

function applyStudyAction(current, action, epoch, timestamp = action.at) {
    const { word, direction, type, remembered, correct, at } = action;
    const next = { correct: 0, wrong: 0, total: 0, ...current, epoch, id: word.id, front: word.front, back: word.back,
        contentVersion: word.contentVersion };
    if (type === 'bookmark') {
        if ((current.bookmarkAt ?? -Infinity) > at) return current;
        return { ...next, bookmarked: action.bookmarked, bookmarkAt: at };
    }
    const priorDirections = word.historyId && current.front && (current.front !== word.front || current.back !== word.back)
        ? undefined : current.directions;
    const before = priorDirections?.[direction];
    if (type === 'memory' && (before?.assessedAt ?? -Infinity) > at) return current;
    const srs = globalThis.StudySRS;
    next.directions = { ...priorDirections, [direction]: type === 'memory'
        ? srs.assess(before, remembered, at) : srs.exercise(before, correct, at) };
    if (type === 'quiz') {
        next.correct = progressCount(current.correct) + Number(correct);
        next.wrong = progressCount(current.wrong) + Number(!correct);
        next.total = progressCount(current.total) + 1;
        if (at >= (current.lastExerciseAt ?? 0)) {
            next.lastExerciseAt = at;
            next.lastAnswered = timestamp;
        }
    }
    return next;
}

function studyCursor(writer) { return 'study.sync.v1.' + writer; }
function progressEpoch(word) { return word.historyId ? (progress.history_questions?.studyEpoch ?? 0) : (progress[word.materialId]?.epoch ?? 0); }
function actionKey(word) {
    return word.historyId ? JSON.stringify([word.historyId, word.front, word.back]) : window.StudyWorkspace?.questionRef(word);
}

function adoptWorkspace(state) {
    workspaceState = state;
    workspacePending = new Map();
    const cursor = progress[studyCursor(state?.writer)]?.sequence ?? 0;
    for (const action of state?.pending ?? []) {
        if (action.sequence <= cursor) continue;
        const key = actionKey(action.word);
        if (!workspacePending.has(key)) workspacePending.set(key, []);
        workspacePending.get(key).push(action);
    }
    setText('workspaceSyncStatus', [
        state?.pending.length && `同期を待っている学習記録 ${state.pending.length}件`,
        state?.dropped && `別の端末でリセットされたため取り込まなかった変更 ${state.dropped}件`
    ].filter(Boolean).join('。'));
}

async function queueStudyAction(word, action, checkpoint, account = captureAccountContext()) {
    if (!studyWorkspace || (!word.materialId && !word.historyId) || !account.uid || !isCurrentAccount(account)) return false;
    const epoch = progressEpoch(word);
    const sync = !currentUser?.isAnonymous;
    const outcome = await studyWorkspace.account(account.uid, state => {
        const { id, front, back, contentVersion, identityVersion, materialId, materialTitle } = word;
        const saved = window.StudyWorkspace.addAction(state, {
            ...action, epoch, sync,
            word: word.historyId ? { id: null, historyId: word.historyId, front, back, contentVersion }
                : { id, front, back, contentVersion, identityVersion, materialId, materialTitle }
        }, checkpoint);
        return { saved, state };
    });
    if (!isCurrentAccount(account)) return false;
    adoptWorkspace(outcome.state);
    void flushStudyActions();
    return outcome.saved;
}

async function syncStudyAction(account, writer, action) {
    const collection = db.collection('users').doc(account.uid).collection('progress');
    const { word } = action;
    const doc = progressDocumentForWord(word, word.historyId ? 'history_questions' : word.materialTitle), key = getWordKey(word);
    const cursor = studyCursor(writer);
    const ref = collection.doc(doc), state = word.materialId && collection.doc(word.materialId), receipt = collection.doc(cursor);
    return db.runTransaction(async tx => {
        const [cursorData, shardData, stateData] = await Promise.all([tx.get(receipt), tx.get(ref), state ? tx.get(state) : null]);
        if (!isCurrentAccount(account)) throw new Error('Account changed.');
        const marker = cursorData.data() ?? {};
        const shard = shardData.data() ?? {};
        const epoch = word.historyId ? shard.studyEpoch ?? 0 : stateData.data()?.epoch ?? 0;
        const previous = shard[key];
        if (window.StudyWorkspace.sequenceDecision(marker.sequence ?? 0, action.sequence) === 'saved') {
            return { doc, shard, cursor, marker, epoch, dropped: marker.droppedSequence === action.sequence };
        }
        const dropped = epoch !== action.epoch;
        const nextMarker = { sequence: action.sequence, droppedSequence: dropped ? action.sequence : 0 };
        if (!dropped) {
            if (previous != null && (typeof previous !== 'object' || Array.isArray(previous))) throw new Error('Invalid progress record.');
            const before = (previous?.epoch ?? 0) === epoch ? previous ?? {} : {};
            const time = firebase.firestore.Timestamp?.fromMillis?.(action.at) ?? firebase.firestore.FieldValue.serverTimestamp();
            const next = applyStudyAction(before, action, epoch, time);
            if (next !== before) {
                tx.set(ref, { [key]: next }, { merge: true });
                shard[key] = next;
            }
        }
        tx.set(receipt, nextMarker);
        return { doc, shard, cursor, marker: nextMarker, epoch, dropped };
    });
}

function flushStudyActions() {
    const account = captureAccountContext();
    if (!studyWorkspace || !account.uid || currentUser.isAnonymous || navigator.onLine === false) return;
    if (workspaceSync?.generation === account.generation) return workspaceSync.promise;
    const job = { generation: account.generation };
    workspaceSync = job;
    job.promise = (async () => {
        while (isCurrentAccount(account) && navigator.onLine !== false) {
            const state = await studyWorkspace.account(account.uid);
            const action = state?.pending[0];
            if (!action || !isCurrentAccount(account)) {
                if (isCurrentAccount(account)) adoptWorkspace(state);
                return;
            }
            const result = await syncStudyAction(account, state.writer, action);
            const data = await studyWorkspace.account(account.uid, stored => {
                if (stored.pending[0]?.sequence !== action.sequence) return stored;
                stored.pending.shift();
                if (result.dropped) stored.dropped++;
                const snapshot = stored.snapshot ??= {};
                snapshot[result.doc] = JSON.parse(JSON.stringify(result.shard));
                snapshot[result.cursor] = result.marker;
                if (result.epoch && action.word.materialId) snapshot[action.word.materialId] = { epoch: result.epoch };
                return stored;
            });
            if (isCurrentAccount(account)) {
                progress[result.doc] = data.snapshot?.[result.doc] ?? result.shard;
                progress[result.cursor] = data.snapshot?.[result.cursor] ?? result.marker;
                if (result.epoch && action.word.materialId) progress[action.word.materialId] = { epoch: result.epoch };
                adoptWorkspace(data);
                workspaceRetryDelay = 5000;
            }
        }
    })().catch(() => {
        if (!isCurrentAccount(account)) return;
        clearTimeout(workspaceRetry);
        workspaceRetry = setTimeout(flushStudyActions, workspaceRetryDelay);
        workspaceRetryDelay = Math.min(300_000, workspaceRetryDelay * 2);
    }).finally(() => {
        if (workspaceSync === job) workspaceSync = undefined;
    });
    return job.promise;
}

async function updateWordProgress(word, sheetName, update) {
    const user = currentUser;
    if (!user || user.isAnonymous || !sheetName) return false;
    const request = progressLoad.request;
    requireProgressReady(user, request);
    const sheetId = progressDocumentForWord(word, sheetName);
    const wordKey = getWordKey(word);
    const collection = db.collection("users").doc(user.uid).collection("progress");
    const ref = collection.doc(sheetId);
    const updated = await db.runTransaction(async transaction => {
        requireProgressReady(user, request);
        const snapshot = await transaction.get(ref);
        const epoch = word.historyId ? snapshot.data()?.studyEpoch ?? 0 :
            word.materialId ? ((await transaction.get(collection.doc(word.materialId))).data()?.epoch ?? 0) : 0;
        requireProgressReady(user, request);
        const entry = snapshot.data()?.[wordKey];
        const current = (entry?.epoch ?? 0) === epoch ? (entry ?? {}) : {};
        if (typeof current !== "object" || Array.isArray(current)) {
            throw new Error("Invalid progress record; refusing to overwrite it.");
        }
        const next = update(current, epoch);
        if (next !== current) transaction.set(ref, { [wordKey]: next }, { merge: true });
        return next;
    });
    // Never expose a failed write as saved, or copy it to another account.
    if (isCurrentProgressRequest(user, request) && progressLoad.status === "ready") {
        if (word.materialId && updated.epoch > progressEpoch(word)) progress[word.materialId] = { epoch: updated.epoch };
        if (!progress[sheetId]) progress[sheetId] = {};
        if (word.historyId && updated.epoch > progressEpoch(word)) progress[sheetId] = { studyEpoch: updated.epoch };
        progress[sheetId][wordKey] = updated;
    }
    return true;
}


// ============================================================
// 進捗ページ：ジャンル一覧
// ============================================================

function loadProgressSheetList() {

    const container =
        document.getElementById(
            "progressSheetList"
        );

    if (!container) {
        return;
    }
    if (!currentUser) {
        clearProgressView(true);
        return;
    }

    if (currentUser && !currentUser.isAnonymous &&
        (progressLoad.status !== "ready" || progressLoad.uid !== currentUser.uid)) {
        container.textContent = "履歴が読み込まれていません。再読み込み後に学習状況を確認してください。";
        return;
    }

    container.innerHTML = "";
    renderLegacyVocabularyProgress();


    learningGenres().forEach(
        sheet => {

            const button =
                document.createElement(
                    "button"
                );

            button.className =
                "progress-sheet-button";

            button.textContent =
                genreLabel(sheet.title);

            button.onclick =
                () =>
                    renderProgress(
                        sheet.title
                    );

            container.appendChild(
                button
            );
        }
    );
}

function renderLegacyVocabularyProgress() {
    const archive = document.getElementById("legacyVocabularyProgress");
    const list = document.getElementById("legacyVocabularyProgressList");
    const prefix = window.StudyMaterials?.prefix;
    if (!archive || !list) return;
    list.textContent = "";
    archive.hidden = true;
    if (!prefix || !currentUser || currentUser.isAnonymous || progressLoad.uid !== currentUser.uid ||
        progressLoad.status !== "ready") return;

    for (const [name, documentProgress] of Object.entries(progress)) {
        if (name.startsWith(prefix) || name.startsWith("history_")) continue;
        const rows = Object.entries(documentProgress).filter(([key, row]) =>
            /^(id|front)_/.test(key) && typeof row?.front === "string" && typeof row.back === "string" &&
            Number.isSafeInteger(row.total) && row.total > 0);
        if (!rows.length) continue;

        const group = document.createElement("details");
        const title = document.createElement("summary");
        title.textContent = `${name}（${rows.length}問）`;
        const words = document.createElement("ul");
        group.append(title, words);
        group.addEventListener("toggle", () => {
            if (!group.open || words.childElementCount) return;
            for (const [, row] of rows) {
                const item = document.createElement("li");
                item.textContent = `${row.front} ／ ${row.back}（回答 ${row.total}、正解 ${progressCount(row.correct)}、誤答 ${progressCount(row.wrong)}）`;
                words.append(item);
            }
        });
        list.append(group);
        archive.hidden = false;
    }
}


// ============================================================
// 進捗表示
// ============================================================

async function renderProgress(
    sheetName
) {
    if (!currentUser) {
        clearProgressView();
        return;
    }
    if (currentUser && !currentUser.isAnonymous &&
        (progressLoad.status !== "ready" || progressLoad.uid !== currentUser.uid)) {
        showProgressLoadStatus("履歴が読み込まれていないため学習状況を表示できません。履歴を再読み込みしてください。", true);
        return;
    }
    clearProgressView();
    const view = { account: captureAccountContext(), loadRequest: progressLoad.request,
        renderRequest: progressRenderRequest, sheetName, pageGeneration };

    try {

        selectedSheet =
            sheetName;


        const { words } = sheetName === 'history_questions'
            ? { words: (await window.loadHistoryQuestions()).map(historyProgressWord) } : await readStudyMaterial(sheetName);
        if (!isCurrentProgressView(view)) return;
        await migrateMaterialProgress(words, view.account);
        if (!isCurrentProgressView(view)) return;


        let totalQuestions = 0;
        let totalCorrect = 0;
        let totalWrong = 0;


        const wordProgressList =
            [];


        words.forEach(
            word => {

                const p =
                    getWordProgress(word, sheetName) || {
                        correct: 0,
                        wrong: 0,
                        total: 0
                    };


                const total =
                    Number(
                        p.total || 0
                    );

                const correct =
                    Number(
                        p.correct || 0
                    );

                const wrong =
                    Number(
                        p.wrong || 0
                    );


                totalQuestions +=
                    total;

                totalCorrect +=
                    correct;

                totalWrong +=
                    wrong;


                const accuracy =
                    total > 0
                        ? correct / total
                        : null;

                const wrongRate =
                    total > 0
                        ? wrong / total
                        : null;


                wordProgressList.push({
                    word,
                    total,
                    correct,
                    wrong,
                    accuracy,
                    wrongRate
                });
            }
        );


        const overallAccuracy =
            totalQuestions > 0
                ? Math.round(
                    totalCorrect /
                    totalQuestions *
                    100
                )
                : 0;


        // ----------------------------------------------------
        // 基本統計
        // ----------------------------------------------------

        setText(
            "progressSheetName",
            genreLabel(sheetName)
        );

        setText(
            "totalQuestions",
            totalQuestions
        );

        setText(
            "overallAccuracy",
            `${overallAccuracy}%`
        );


        // 現在の連続正解・最高連続正解
        // 現段階では0
        setText(
            "currentStreak",
            0
        );

        setText(
            "bestStreak",
            0
        );


        // ----------------------------------------------------
        // 誤答率バケット
        // ----------------------------------------------------

        const buckets = [
            0,
            0,
            0,
            0,
            0,
            0
        ];


        wordProgressList.forEach(
            item => {

                if (
                    item.total === 0
                ) {

                    buckets[5]++;

                    return;
                }


                const rate =
                    item.wrongRate *
                    100;


                if (rate <= 20) {

                    buckets[0]++;

                } else if (
                    rate <= 40
                ) {

                    buckets[1]++;

                } else if (
                    rate <= 60
                ) {

                    buckets[2]++;

                } else if (
                    rate <= 80
                ) {

                    buckets[3]++;

                } else {

                    buckets[4]++;
                }
            }
        );


        for (
            let i = 0;
            i < buckets.length;
            i++
        ) {

            setText(
                `bucket${i}`,
                `${buckets[i]}${sheetName === 'history_questions' ? '問' : '単語'}`
            );
        }


        // ----------------------------------------------------
        // 単語一覧
        // ----------------------------------------------------

        window.currentProgressWords =
            wordProgressList;
        progressViewContext = view;

        renderWordProgress();

    } catch (error) {

        if (!isCurrentProgressView(view)) return;
        console.error("renderProgress error.");

        alert(
            "学習状況の読み込みに失敗しました。"
        );
    }
}


// ============================================================
// 単語別進捗表示
// ============================================================

function renderWordProgress() {
    if (!progressViewContext || !isCurrentProgressView(progressViewContext)) {
        clearProgressView();
        return;
    }

    const container =
        document.getElementById(
            "wordProgressList"
        );

    if (!container) {
        return;
    }


    const list =
        [
            ...(window.currentProgressWords || [])
        ];


    const select =
        document.getElementById(
            "wordSortSelect"
        );


    const sortMode =
        select
            ? select.value
            : "weak";


    // --------------------------------------------------------
    // 並び替え
    // --------------------------------------------------------

    list.sort(
        (a, b) => {

            if (
                sortMode ===
                "unlearned"
            ) {

                if (
                    a.total === 0 &&
                    b.total !== 0
                ) {
                    return -1;
                }

                if (
                    a.total !== 0 &&
                    b.total === 0
                ) {
                    return 1;
                }
            }


            if (
                sortMode ===
                "accuracy"
            ) {

                const aValue =
                    a.accuracy === null
                        ? -1
                        : a.accuracy;

                const bValue =
                    b.accuracy === null
                        ? -1
                        : b.accuracy;

                return (
                    aValue -
                    bValue
                );
            }


            if (
                sortMode ===
                "questions"
            ) {

                return (
                    b.total -
                    a.total
                );
            }


            if (
                sortMode ===
                "alphabetical"
            ) {

                return String(
                    a.word.front
                ).localeCompare(
                    String(
                        b.word.front
                    ),
                    "ja"
                );
            }


            // 苦手順
            if (
                a.total === 0 &&
                b.total !== 0
            ) {

                return -1;
            }

            if (
                a.total !== 0 &&
                b.total === 0
            ) {

                return 1;
            }


            const aRate =
                a.wrongRate === null
                    ? -1
                    : a.wrongRate;

            const bRate =
                b.wrongRate === null
                    ? -1
                    : b.wrongRate;


            if (
                aRate !== bRate
            ) {

                return (
                    bRate -
                    aRate
                );
            }


            return String(
                a.word.front
            ).localeCompare(
                String(
                    b.word.front
                ),
                "ja"
            );
        }
    );


    // --------------------------------------------------------
    // HTML生成
    // --------------------------------------------------------

    container.innerHTML = "";


    list.forEach(
        item => {

            const row =
                document.createElement(
                    "div"
                );

            row.className =
                "word-progress-row";


            const front =
                document.createElement(
                    "div"
                );

            front.className =
                "word-progress-front";

            front.textContent =
                item.word.front;


            const back =
                document.createElement(
                    "div"
                );

            back.className =
                "word-progress-back";

            back.textContent =
                item.word.back;


            const status =
                document.createElement(
                    "div"
                );

            status.className =
                "word-progress-status";


            if (
                item.total === 0
            ) {

                status.textContent =
                    "未学習";

            } else {

                const accuracy =
                    Math.round(
                        item.accuracy *
                        100
                    );

                const wrongRate =
                    Math.round(
                        item.wrongRate *
                        100
                    );


                status.textContent =
                    `${item.total}問 / 正答率${accuracy}% / 誤答率${wrongRate}%`;
            }


            row.appendChild(
                front
            );

            row.appendChild(
                back
            );

            row.appendChild(
                status
            );


            container.appendChild(
                row
            );
        }
    );
}


// ============================================================
// 進捗リセット
// ============================================================

async function resetMaterialProgress(materialId) {
    const user = currentUser, request = progressLoad.request;
    const ref = db.collection('users').doc(user.uid).collection('progress').doc(materialId);
    const state = await db.runTransaction(async transaction => {
        requireProgressReady(user, request);
        const snapshot = await transaction.get(ref);
        requireProgressReady(user, request);
        const next = { epoch: progressCount(snapshot.data()?.epoch) + 1 };
        transaction.set(ref, next);
        return next;
    });
    if (isCurrentProgressRequest(user, request)) progress[materialId] = state;
}

async function resetProgress() {
    const account = captureAccountContext();
    const sheetName = selectedSheet;

    if (!currentUser) {
        return;
    }


    if (
        currentUser.isAnonymous
    ) {

        alert(
            "匿名ユーザーの学習記録は保存されていません。"
        );

        return;
    }


    if (!selectedSheet) {

        alert(
            "ジャンルが選択されていません。"
        );

        return;
    }


    const confirmed =
        confirm(
            `「${selectedSheet}」の学習状況をすべてリセットしますか？`
        );


    if (!confirmed) {
        return;
    }


    try {
        const material = SHEETS.find(sheet => sheet.title === sheetName);
        if (sheetName === 'history_questions' && studyWorkspace) {
            const user = currentUser, request = progressLoad.request;
            const ref = db.collection('users').doc(user.uid).collection('progress').doc(sheetName);
            const state = await db.runTransaction(async tx => {
                requireProgressReady(user, request);
                const snapshot = await tx.get(ref);
                requireProgressReady(user, request);
                const next = { studyEpoch: progressCount(snapshot.data()?.studyEpoch) + 1 };
                tx.set(ref, next);
                return next;
            });
            if (!isCurrentProgressRequest(user, request)) return;
            progress[sheetName] = state;
            await renderProgress(sheetName);
            if (isCurrentAccount(account)) alert("学習状況をリセットしました。");
            return;
        }
        if (material?.materialId) {
            await resetMaterialProgress(material.materialId);
            if (!isCurrentAccount(account)) return;
            await renderProgress(sheetName);
            if (isCurrentAccount(account)) alert("学習状況をリセットしました。");
            return;
        }
        const sheetId = getProgressDocumentId(sheetName);


        await db
            .collection("users")
            .doc(
                currentUser.uid
            )
            .collection("progress")
            .doc(
                sheetId
            )
            .delete();

        if (!isCurrentAccount(account)) return;

        delete progress[
            getProgressDocumentId(sheetName)
        ];


        await renderProgress(
            sheetName
        );

        if (!isCurrentAccount(account)) return;

        alert(
            "学習状況をリセットしました。"
        );

    } catch (error) {

        if (!isCurrentAccount(account)) return;
        console.error("resetProgress error.");

        alert(
            "学習状況のリセットに失敗しました。"
        );
    }
}


// ============================================================
// アカウントページ
// ============================================================

function updateAccountPage() {

    const status =
        document.getElementById(
            "accountStatus"
        );

    const email =
        document.getElementById(
            "accountEmail"
        );

    const registerButton =
        document.getElementById(
            "accountRegisterButton"
        );


    if (!currentUser) {

        if (status) {
            status.textContent =
                "未ログイン";
        }

        if (email) {
            email.textContent =
                "-";
        }

        if (registerButton) {
            registerButton.style.display =
                "";
        }

        return;
    }


    if (
        currentUser.isAnonymous
    ) {

        if (status) {
            status.textContent =
                "匿名利用中";
        }

        if (email) {
            email.textContent =
                "登録なし";
        }

        if (registerButton) {
            registerButton.style.display =
                "";
        }

    } else {

        if (status) {
            status.textContent =
                "登録済み";
        }

        if (email) {
            email.textContent =
                currentUser.email ||
                "-";
        }

        if (registerButton) {
            registerButton.style.display =
                "none";
        }
    }
}


// ============================================================
// テキスト設定
// ============================================================

function setText(
    elementId,
    value
) {

    const element =
        document.getElementById(
            elementId
        );

    if (element) {

        element.textContent =
            value;
    }
}


// ============================================================
// HTMLエスケープ
// ============================================================

function escapeHtml(value) {

    return String(
        value ?? ""
    )
        .replace(
            /&/g,
            "&amp;"
        )
        .replace(
            /</g,
            "&lt;"
        )
        .replace(
            />/g,
            "&gt;"
        )
        .replace(
            /"/g,
            "&quot;"
        )
        .replace(
            /'/g,
            "&#039;"
        );
}


// ============================================================
// シャッフル
// ============================================================

function shuffleArray(array) {

    for (
        let i =
            array.length - 1;
        i > 0;
        i--
    ) {

        const j =
            Math.floor(
                Math.random() *
                (i + 1)
            );


        [
            array[i],
            array[j]
        ] =
        [
            array[j],
            array[i]
        ];
    }


    return array;
}

// Preserve existing progress fields; history uses its reserved genre.
async function recordHistoryAnswer(question, correct) {
    if (!currentUser || currentUser.isAnonymous) return false;
    const account = captureAccountContext();
    const at = Date.now();
    const word = historyProgressWord(question);
    if (globalThis.StudySRS) word.contentVersion = await globalThis.StudyMaterials.version(word.front, word.back);
    if (!isCurrentAccount(account)) return false;
    await recordAnswer(word, correct, "history_questions", 'frontToBack', at);
    return true;
}

async function historyCheckpointWord(question) {
    const word = historyProgressWord(question);
    const contentVersion = await window.StudyMaterials.version(word.front,
        JSON.stringify([question.choice1, question.choice2, question.choice3, question.choice4, question.answer]));
    return { ...word, contentVersion, question };
}

async function startHistoryCheckpoint(questions, resume) {
    const account = captureAccountContext();
    if (!studyWorkspace || !account.uid || currentUser.isAnonymous) return null;
    const words = await Promise.all(questions.map(historyCheckpointWord));
    if (!isCurrentAccount(account)) return null;
    const id = resume?.plan.id ?? window.StudyProgressCore.id();
    const steps = resume?.steps ?? words.map((_, index) => index);
    const plan = resume?.plan ?? window.StudyWorkspace.sessionPlan(words, {
        id, activity: 'quiz', title: '世界史一問一答', history: true, materials: []
    });
    const ready = resume ? Promise.resolve(true) : studyWorkspace.account(account.uid, state => {
        state.sessions[id] = plan;
        return true;
    }).catch(() => false);
    return { id, words, steps, account, ready };
}

async function saveHistoryCheckpoint(checkpoint, index, question, correct) {
    const stored = checkpoint?.words[index];
    if (!stored) return recordHistoryAnswer(question, correct);
    const saved = await saveVocabularyStep(stored, { type: 'quiz', direction: 'frontToBack', correct, at: Date.now() },
        { correct }, checkpoint, index);
    return saved === null ? recordHistoryAnswer(question, correct) : saved;
}

function genreLabel(name) { return name === 'history_flow' ? '世界史の流れ' : name === 'history_questions' ? '世界史一問一答' : name; }
function learningGenres() { return [...SHEETS.filter(s=>s.title!=='history_questions'), {title:'history_questions'}]; }
function historyProgressWord(question) { return {historyId:question.id,id:null,front:question.question,back:question['choice'+question.answer]}; }

async function openHistorySettings() { return selectSheet('history_questions'); }

function saveStudySettings() {
    if (!selectedSheet) return;
    const scope = document.querySelector?.('[name=historyScope]:checked')?.value;
    const order = document.getElementById('historyOrder')?.value;
    const start = document.getElementById('startIdInput')?.value;
    const end = document.getElementById('endIdInput')?.value;
    try {
        window.localStorage.setItem(studySettingsKey(), JSON.stringify({
            ...studySettings, scope, order, start, end,
            filters: Object.fromEntries(Object.entries(historyFilters).map(([key, set]) => [key, [...set]]))
        }));
    } catch (_) { /* Settings remain available for this open page. */ }
}

function studySettingsKey() {
    const id = vocabularyScope ?? SHEETS.find(sheet => sheet.title === selectedSheet)?.materialId ?? selectedSheet;
    return 'study-settings:v2:' + JSON.stringify([currentUser?.uid ?? null, id]);
}

function restoreStudySettings() {
    if (!selectedSheet) return;
    const key = studySettingsKey();
    if (currentSettingsGenre === key) return;
    currentSettingsGenre = key;
    if (vocabularyScope || SHEETS.some(sheet => sheet.title === selectedSheet && sheet.materialId)) {
        studySettings = { ...defaultStudySettings };
        for (const id of ['startIdInput', 'endIdInput']) {
            const input = document.getElementById(id);
            if (input) input.value = '';
        }
    }
    let saved;
    try { saved = JSON.parse(window.localStorage.getItem(key)); }
    catch (_) { return; }
    if (!saved) return;
    for (const key of Object.keys(studySettings)) {
        if (document.querySelectorAll(`.setting-option[data-setting="${key}"]`).length &&
            [...document.querySelectorAll(`.setting-option[data-setting="${key}"]`)].some(option => option.dataset.value === String(saved[key]))) {
            studySettings[key] = saved[key];
        }
    }
    for (const [id, key] of [['startIdInput', 'start'], ['endIdInput', 'end']]) {
        const input = document.getElementById(id);
        if (input && typeof saved[key] === 'string') input.value = saved[key];
    }
    if (selectedSheet !== 'history_questions') return;
    const order = document.getElementById('historyOrder');
    if (order && ['random', 'registered'].includes(saved.order)) {
        order.value = saved.order;
        order.dispatchEvent?.(new Event('change'));
    }
    for (const radio of document.querySelectorAll('[name=historyScope]')) radio.checked = radio.value === (saved.scope || 'all');
    for (const [key, set] of Object.entries(historyFilters)) {
        set.clear();
        if (Array.isArray(saved.filters?.[key])) for (const code of saved.filters[key]) if (typeof code === 'string') set.add(code);
    }
}

function isSpacedReview() {
    return studySettings.mode === 'due' || studySettings.mode === 'recommended';
}

function reviewLimitsKey() {
    return 'study-review:v1:' + JSON.stringify(currentUser?.uid ?? null);
}

function loadReviewLimits() {
    let saved;
    try { saved = JSON.parse(window.localStorage.getItem(reviewLimitsKey())); } catch { /* Use defaults. */ }
    return window.StudySRS.limits(saved ?? {});
}

function saveReviewLimits() {
    const caps = window.StudySRS.limits({
        newLimit: document.getElementById('reviewNewLimit')?.value,
        reviewLimit: document.getElementById('reviewSessionLimit')?.value
    });
    try { window.localStorage.setItem(reviewLimitsKey(), JSON.stringify(caps)); } catch { /* Use defaults. */ }
    updateActivitySettings();
    updateBeginStudyButton();
}

function studyDirectionFor(word, direction) {
    const row = getWordProgress(word, word.historyId ? 'history_questions' : word.materialTitle);
    if (word.historyId && (row?.front !== word.front || row?.back !== word.back)) return undefined;
    return row?.directions?.[direction];
}

function newlyStudiedOn(day) {
    let count = 0;
    for (const [id, records] of Object.entries(progress)) {
        const material = id.startsWith(window.StudyMaterials.prefix) && id.includes('.p') ? id.slice(0, id.lastIndexOf('.p')) : null;
        for (const row of Object.values(records)) {
            if (!row?.directions || (material && (row.epoch ?? 0) !== (progress[material]?.epoch ?? 0))) continue;
            for (const state of Object.values(row.directions)) if (state.firstStudiedDay === day) count++;
        }
    }
    for (const actions of workspacePending.values()) {
        const word = actions[0].word;
        const entry = progress[progressDocumentForWord(word, 'history_questions')]?.[getWordKey(word)];
        const row = (entry?.epoch ?? 0) === progressEpoch(word) ? entry : undefined;
        const after = getWordProgress(word, word.historyId ? 'history_questions' : word.materialTitle);
        for (const [direction, state] of Object.entries(after?.directions ?? {})) {
            if (state.firstStudiedDay === day && row?.directions?.[direction]?.firstStudiedDay !== day) count++;
        }
    }
    return count;
}

function selectSpacedReview(words, direction, dueOnly = false, now = Date.now()) {
    const day = window.StudyProgressCore.dayOf(now);
    return window.StudySRS.select(words, word => studyDirectionFor(word, word.historyId ? 'frontToBack' : direction),
        { ...loadReviewLimits(), day, dueOnly, newDone: newlyStudiedOn(day) });
}

function updateActivitySettings() {
    const limits = document.getElementById('reviewLimits');
    if (limits) limits.hidden = !isSpacedReview();
    if (isSpacedReview()) {
        const config = loadReviewLimits();
        for (const [id, value] of [['reviewNewLimit', config.newLimit], ['reviewSessionLimit', config.reviewLimit]]) {
            const field = document.getElementById(id);
            if (field) field.value = String(value);
        }
    }
    const meaning = document.getElementById('vocabularyMeaning');
    if (meaning) meaning.hidden = selectedSheet === 'history_questions' || studySettings.activity === 'memory';
}

function configureGenreSettings() {
    const history = selectedSheet === 'history_questions';
    if (history !== settingsUseHistory) {
        if (history) {
            vocabularySettingsSnapshot = {...studySettings};
            studySettings = {...studySettings,...historySettingsSnapshot};
        } else {
            historySettingsSnapshot = {mode:studySettings.mode,count:studySettings.count};
            studySettings = {...(vocabularySettingsSnapshot || studySettings)};
        }
        settingsUseHistory = history;
    }
    restoreStudySettings();
    for (const id of ['vocabularyActivity','vocabularyMeaning','vocabularyFormat','vocabularyRange']) {
        const section=document.getElementById(id);
        if (section) {
            section.hidden=history;
            section.querySelectorAll('button,input,select').forEach(control=>{control.disabled=history;});
        }
    }
    updateActivitySettings();
    const filters=document.getElementById('historyFilters');
    if(filters)filters.hidden=!history;
    const count=document.getElementById('historyThirty');
    if(count){count.hidden=!history;count.disabled=!history;}
    if(!history&&studySettings.count==='30')studySettings.count='10';
    const labels = {normal:['通常','すべての問題から出題'],weak:['苦手','累積誤答率41%以上'],incorrect:['誤答経験あり','1回でも間違えた問題'],unlearned:['未学習','まだ回答していない問題']};
    document.querySelectorAll('.setting-option[data-setting="mode"]').forEach(button=>{
        if(!button.dataset?.value)return;
        button.classList.toggle('selected',button.dataset.value===studySettings.mode);
        const pair=labels[button.dataset.value];
        button.hidden = history && ['memorizing', 'bookmarked'].includes(button.dataset.value);
        button.disabled = button.hidden;
        if (!pair) return;
        const strong=button.querySelector?.('strong'),span=button.querySelector?.('span');
        if(strong)strong.textContent=pair[0];
        if(span)span.textContent=history?pair[1]:{normal:'すべての単語から出題',weak:'誤答率41%以上の単語',incorrect:'1回でも間違えたことのある単語',unlearned:'まだ回答したことのない単語'}[button.dataset.value];
    });
    document.querySelectorAll('.setting-option').forEach(button => {
        if (!button.dataset?.setting) return;
        const checked = button.dataset.value === String(studySettings[button.dataset.setting]);
        button.classList.toggle('selected', checked);
        button.setAttribute?.('aria-pressed', String(checked));
    });
}

async function selectHistoryGenre(account, selection) {
    selectedSheet='history_questions'; historyQuestions=[];
    vocabularyScope = null;
    updateSelectedSheetName(); showPage('settingsPage');
    const page=pageGeneration;
    setText('settingsMessage','世界史の公開問題と地域マスターを読み込んでいます…');
    updateBeginStudyButton();
    try {
        const rows=await window.loadHistoryQuestions();
        if(!isCurrentAccount(account)||selection!==sheetSelectionRequest||page!==pageGeneration||selectedSheet!=='history_questions')return;
        historyQuestions=rows;
        renderHistoryFilters();
        updateBeginStudyButton();
    } catch (_) {
        if(!isCurrentAccount(account)||selection!==sheetSelectionRequest||page!==pageGeneration)return;
        setText('settingsMessage','世界史の問題を取得できませんでした。接続を確認し、世界史ジャンルを選び直してください。');
    }
}

function historySavingNotice() {
    if(!currentUser||currentUser.isAnonymous)return '未ログイン・匿名利用では履歴を保存しません。';
    if (studyWorkspace && progressLoad.status === 'cached') return '履歴は端末に記録し、接続後に同期します。';
    if(progressLoad.status!=='ready'||progressLoad.uid!==currentUser.uid)return '履歴が未読込のため保存を停止しています。履歴を再読み込みしてください。';
    return '';
}

function historyCandidates() {
    const mode=studySettings.mode;
    if(mode!=='normal'&&currentUser&&!currentUser.isAnonymous&&(!['ready', 'cached'].includes(progressLoad.status)||progressLoad.uid!==currentUser.uid)) {
        setText('settingsMessage','履歴を読み込めないため、このモードは開始できません。履歴を再読み込みしてください。');
        return [];
    }
    const core=window.HistoryClassification;
    if(!core?.master)return [];
    const scope = document.querySelector?.('[name=historyScope]:checked')?.value;
    const filters = Object.fromEntries(Object.entries(historyFilters).map(([key, set]) =>
        [key, !scope || key === 'centuries' || scope === key ? [...set] : []]));
    if (scope && scope !== 'all' && !filters[scope]?.length) {
        setText('settingsMessage', '範囲を指定する項目を選んでください。');
        return [];
    }
    let result=historyQuestions.filter(q=>{
        const p=getWordProgress(historyProgressWord(q), 'history_questions')||{},total=Number(p.total||0),wrong=Number(p.wrong||0);
        const allowed=mode==='normal'||isSpacedReview()||(mode==='weak'&&total>0&&wrong/total>=0.41)||(mode==='incorrect'&&wrong>0)||(mode==='unlearned'&&total===0);
        return allowed && core.matches(q, filters, core.master);
    });
    if (isSpacedReview()) {
        const candidates = result.map(question => ({ ...historyProgressWord(question), question }));
        result = selectSpacedReview(candidates, 'frontToBack', mode === 'due').map(item => item.question);
    }
    setText('settingsMessage', result.length ? `条件に合う問題：${result.length}問。${historySavingNotice()}` : '条件に合う問題がありません。学習モード・分類を変更するか、公開問題の登録を確認してください。');
    return result;
}

function renderHistoryFilters() {
    const container=document.getElementById('historyFilterOptions');
    if(!container)return;
    container.replaceChildren();
    const core=window.HistoryClassification,master=core.master;
    const checkboxes=[];
    function updateChecks() {
        for(const {input,axis,code} of checkboxes) {
            const selected=historyFilters[axis]; input.checked=selected.has(code);
            if(axis==='areas') {
                const children=[...core.descendants(master,[code])].filter(c=>c!==code);
                input.indeterminate=children.some(c=>selected.has(c))&&(!selected.has(code)||children.some(c=>!selected.has(c)));
            }
        }
        for(const [axis,set]of Object.entries(historyFilters))setText('historySelected_'+axis,`${set.size}件選択（0件は全範囲）`);
        updateBeginStudyButton();
    }
    function box(parent,axis,code,label) {
        const line=document.createElement('label'),input=document.createElement('input');
        input.type='checkbox'; input.value=code;input.dataset.axis=axis;
        input.addEventListener('change',()=>{
            const selected=historyFilters[axis];
            const affected=axis==='areas'?[...core.descendants(master,[code])]:[code];
            for(const c of affected)input.checked?selected.add(c):selected.delete(c);
            if(!input.checked&&axis==='areas')for(const ancestor of [...selected])if(core.descendants(master,[ancestor]).has(code))selected.delete(ancestor);
            updateChecks();
            saveStudySettings();
        });
        line.appendChild(input);line.appendChild(document.createTextNode(label));parent.appendChild(line);
        checkboxes.push({input,axis,code});
    }
    for(const [axis,label]of [['periods','時代'],['centuries','世紀'],['areas','地域']]) {
        const details=document.createElement('details'),summary=document.createElement('summary'),count=document.createElement('span');
        details.dataset.historyAxis = axis;
        count.id='historySelected_'+axis;summary.textContent=label+' ';summary.appendChild(count);details.appendChild(summary);
        const controls=document.createElement('div');controls.className='history-filter-controls';
        const entries=axis==='periods'?Object.keys(core.PERIODS):axis==='centuries'?[...new Set(historyQuestions.flatMap(q=>q.century_codes.split(';').filter(Boolean)))].sort((a,b)=>core.centuryRange(a)[0]-core.centuryRange(b)[0]):[...master.values()].filter(n=>n.active).map(n=>n.code);
        for(const [text,select]of [['全範囲（指定なし）',false],['すべてチェック',true]]){
            const button=document.createElement('button');button.type='button';button.className='change-sheet-button';button.textContent=text;
            button.addEventListener('click',()=>{historyFilters[axis].clear();if(select)for(const code of entries)historyFilters[axis].add(code);updateChecks();saveStudySettings();});controls.appendChild(button);
        }
        details.appendChild(controls);
        if(axis==='areas') {
            function node(parent,region,path=new Set()) {
                if(!region.active||path.has(region.code))return;
                const children=[...master.values()].filter(n=>n.parents.includes(region.code)&&n.active);
                const group=document.createElement(children.length?'details':'div');group.className='history-region-node';
                if(children.length){const title=document.createElement('summary');title.textContent=region.label;group.appendChild(title);}
                box(group,axis,region.code,region.label+' 全体');
                for(const child of children)node(group,child,new Set([...path,region.code]));
                parent.appendChild(group);
            }
            for(const region of master.values())if(!region.parents.length)node(details,region);
        } else {
            for(const code of entries)box(details,axis,code,axis==='periods'?core.PERIOD_LABELS[code]:(code.startsWith('bce_')?'紀元前':'西暦')+Number(code.split('_')[1])+'世紀');
            if(!entries.length){const note=document.createElement('p');note.textContent='世紀が分類された問題はまだありません。';details.appendChild(note);}
        }
        container.appendChild(details);
    }
    const scopeRadios = [...document.querySelectorAll('[name=historyScope]')];
    const updateScope = () => {
        const scope = scopeRadios.find(radio => radio.checked)?.value;
        for (const panel of container.querySelectorAll?.('[data-history-axis]') ?? []) {
            panel.hidden = panel.dataset.historyAxis !== 'centuries' && panel.dataset.historyAxis !== scope;
            if (panel.dataset.historyAxis === scope) panel.open = true;
        }
        updateChecks();
    };
    for (const radio of scopeRadios) radio.onchange = updateScope;
    if (scopeRadios.length) updateScope();
    else updateChecks();
}
