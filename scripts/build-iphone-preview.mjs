// Creates a local, synthetic artifact. Hosting is a separate operation.
import { copyFile, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildWeb, HISTORY_DEMO_SDK, webSourceFiles } from './build-web.mjs';
import { loadHistoryQuizCsv, readHistoryQuizCsv } from './history-quiz-details.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
const filename = fileURLToPath(import.meta.url);

function previewServices(pilotQuestions, emulatorOrigins, gatewayPreview) {
    const vocabID = 'iphone-review-vocab';
    const historyID = 'iphone-review-history';
    const cards = {
        '英単語（検証）': [['ID', '表面', '裏面', 'front_tags', 'back_tags'],
            ['1', 'capital of Japan', '東京', '', 'geography/city']],
        '古文（検証）': [['ID', '表面', '裏面'],
            ['2', 'いと', 'たいへん'], ['3', 'をかし', '趣がある'], ['4', 'なほ', 'やはり'], ['5', 'すなはち', 'すぐに']],
        '数値（検証）': [['ID', '表面', '裏面', 'front_tags', 'back_tags'],
            ['6', '架空の展示Aの重さ', '10 kg', '', 'number/mass'],
            ['7', '架空の模型Bの重さ', '20 kg', '', 'number/mass'],
            ['8', '架空の容器Cの分量', '30 kg', '', 'number/mass'],
            ['9', '架空の待ち時間', '3分', '', 'number/duration']],
    };
    const history = pilotQuestions ?? [
        ['id','source_id','question','choice1','choice2','choice3','choice4','answer','explanation'],
        ['h001','synthetic','架空の会議で配布されたものは？','地図','画像','楽譜','資料','4','操作確認用の架空問題です。'],
    ];

    const nativeFetch = window.fetch.bind(window);
    const jsonResponse = data => new Response(JSON.stringify(data), {headers:{'Content-Type':'application/json'}});
    window.fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input, location.href);
        const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
        if (window.HistoryFlowDemo && emulatorOrigins.includes(url.origin)) return nativeFetch(input, init);
        if (gatewayPreview && url.origin === location.origin && url.pathname.startsWith('/__c4/')) {
            return nativeFetch(input, init);
        }
        if (method.toUpperCase() !== 'GET') return new Response(null, { status: 403 });
        if (url.origin === location.origin) return nativeFetch(input, init);
        if (url.origin === 'https://sheets.googleapis.com') {
            const base = '/v4/spreadsheets/' + vocabID;
            if (url.pathname === base) {
                return jsonResponse({ sheets: Object.keys(cards).map((title,sheetId) => ({properties:{title,sheetId}})) });
            }
            if (url.pathname.startsWith(base + '/values/')) {
                const title = decodeURIComponent(url.pathname.split('/').at(-1)).slice(1,-1);
                if (Object.hasOwn(cards,title)) return jsonResponse({ values:cards[title] });
            }
            if (url.pathname.startsWith('/v4/spreadsheets/' + historyID + '/values/')) {
                return jsonResponse({ values:history });
            }
        }
        return new Response(null, { status:403 });
    };

    let changed;
    const auth = {
        setPersistence: async () => {},
        onAuthStateChanged(callback) { changed = callback; callback(null); },
        async signInAnonymously() { await changed({uid:'iphone-review-guest',isAnonymous:true}); },
        async signOut() { await changed(null); },
    };
    const authFactory = () => auth;
    authFactory.Auth = { Persistence:{LOCAL:'synthetic'} };
    window.firebase = { initializeApp: () => ({}), auth:authFactory, firestore: () => Object.freeze({}) };
}

function replaceRequired(text, pattern, replacement) {
    if (!pattern.test(text)) throw Error('Preview bootstrap no longer matches the application source.');
    return text.replace(pattern, () => replacement);
}

export async function buildIphonePreview(outputDir, historyQuizCsv = null, { emulatorPreview = false, gatewayPreview = false } = {}) {
    if (emulatorPreview && gatewayPreview) throw Error('Select one preview transport.');
    const staging = await mkdtemp(path.join(tmpdir(), 'vocab-iphone-preview-'));
    try {
        for (const name of await webSourceFiles(project)) {
            const source = path.join(project, name);
            const stat = await lstat(source);
            if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink > 1) throw Error('Unsafe preview source.');
            const target = path.join(staging, name);
            await mkdir(path.dirname(target), {recursive:true});
            await copyFile(source, target);
        }
        const read = name => readFile(path.join(staging,name),'utf8');
        const write = (name,content) => writeFile(path.join(staging,name),content);
        const writeJSON = (name,data) => write(name,JSON.stringify(data,null,2)+'\n');

        let script = await read('script.js');
        script = replaceRequired(script, /const FIREBASE_CONFIG\s*=\s*\{[^}]*\};/, 'const FIREBASE_CONFIG = {};');
        script = replaceRequired(script, /const GOOGLE_SHEETS_API_KEY\s*=\s*"[^"]*";/, 'const GOOGLE_SHEETS_API_KEY = "synthetic";');
        script = replaceRequired(script, /const SHEET_ID\s*=\s*"[^"]*";/, 'const SHEET_ID = "iphone-review-vocab";');
        let pilotQuestions = historyQuizCsv === null ? null :
            (await loadHistoryQuizCsv(historyQuizCsv, JSON.parse(await read('history-regions.json')))).values;
        let demoCode = '';
        if (emulatorPreview) {
            for (const sdk of HISTORY_DEMO_SDK) await copyFile(path.join(project, 'node_modules', 'firebase', sdk), path.join(staging, sdk));
        }
        if (emulatorPreview || gatewayPreview) {
            const { entries } = JSON.parse(await read('history-flow-v2-catalog.json'));
            const related = new Set();
            const index = await Promise.all(entries.map(async ({ id, revision }) => {
                const passage = JSON.parse(await read(`history-flow-v2-content/${id}.json`));
                for (const subject of [passage, ...passage.blanks]) {
                    for (const linkedId of subject.history_question_ids || []) related.add(linkedId);
                }
                const byId = new Map(passage.blanks.map(blank => [blank.id, blank]));
                return { id, revision, patterns: passage.patterns.map(pattern => ({
                    id: pattern.id, slots: pattern.slots.map(slot => ({
                        format: slot.format, knowledgeIds: byId.get(slot.blank_id).knowledge_ids || [],
                        attribute: byId.get(slot.blank_id).attribute
                    }))
                })) };
            }));
            if (pilotQuestions === null) {
                const csv = await readHistoryQuizCsv(path.join(project, 'config/history-quiz-reviewed.csv'));
                const { values } = await loadHistoryQuizCsv(csv, JSON.parse(await read('history-regions.json')));
                pilotQuestions = [values[0], ...values.slice(1).filter(row => related.has(row[0]))];
            }
            demoCode = 'window.HISTORY_FLOW_DEMO_INDEX = ' + JSON.stringify(index) + ';\n' +
                await readFile(path.join(project, 'scripts', gatewayPreview ? 'history-flow-preview-transport.js' :
                    'history-flow-demo-bootstrap.js'), 'utf8') + '\n' +
                await readFile(path.join(project, 'scripts/history-flow-demo-client.js'), 'utf8') + '\n';
        }
        const emulatorOrigins = emulatorPreview ? ['http://127.0.0.1:18080', 'http://127.0.0.1:19099'] : [];
        await write('script.js', demoCode + '(' + previewServices.toString() + ')(' +
            JSON.stringify(pilotQuestions) + ', ' + JSON.stringify(emulatorOrigins) + ', ' + gatewayPreview + ');\n' + script);

        let html = (await read('index.html')).replace(/^\s*<script src="https:\/\/www\.gstatic\.com\/firebasejs\/[^"]+"[^>]*><\/script>/gm,'');
        const connect = emulatorPreview ? " http://127.0.0.1:18080 http://127.0.0.1:19099 ws://127.0.0.1:18080" : '';
        html = replaceRequired(html, /<head>/, '<head>\n<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; script-src \'self\' \'unsafe-inline\'; style-src \'self\' \'unsafe-inline\'; connect-src \'self\'' + connect + '; object-src \'none\'; form-action \'none\'; base-uri \'none\'">');
        html = replaceRequired(html, /<title>[^<]*<\/title>/, '<title>単語学習・iPhone検証用</title>');
        const note = gatewayPreview ? '所有者限定テスト版・履歴は専用のデモ環境へ保存' : emulatorPreview ? '長文履歴デモ・端末内のテスト用接続先のみ' :
            pilotQuestions ? '世界史の作問プレビュー・履歴保存なし' : 'iPhone検証用・長文以外は架空の教材・履歴保存なし';
        html = replaceRequired(html, /<body>/, '<body>\n<p role="note">' + note + '</p>');
        if (emulatorPreview) {
            html = replaceRequired(html, /<script src="script.js"><\/script>/,
                HISTORY_DEMO_SDK.map(name => `<script src="${name}"></script>`).join('\n') + '\n<script src="script.js"></script>');
        }
        if (gatewayPreview) {
            html = replaceRequired(html, /<label>テスト用メール <input id="flowV2DemoEmail"[^>]+><\/label>/,
                '<input id="flowV2DemoEmail" type="hidden" value="owner@example.test">');
            html = replaceRequired(html, /<label>テスト用パスワード /, '<label>所有者のテスト用パスフレーズ ');
            html = replaceRequired(html, /<button id="flowV2DemoRegister"[^>]+>/, '<button id="flowV2DemoRegister" type="button" hidden disabled>');
        }
        await write('index.html',html);

        const manifest = JSON.parse(await read('manifest.json'));
        await writeJSON('manifest.json',{...manifest,name:'単語学習・iPhone検証用',short_name:'単語学習 検証'});
        await write('history-config.js','window.HISTORY_QUESTIONS_CONFIG = {spreadsheetId:"iphone-review-history",sheetName:"history_questions",apiKey:"synthetic"};\n');
        await write('history-flow-config.js','window.HISTORY_FLOW_CONFIG = {mode:"static"};\n');
        const samples = await Promise.all(['history-flow.sample.json','history-flow-cloze.sample.json']
            .map(async name => JSON.parse(await readFile(path.join(project,'templates',name),'utf8'))));
        await writeJSON('history-flow-data.json',{schema_version:'1.1',questions:samples.flatMap(sample => sample.questions)});
        const dictionary = JSON.parse(await read('choice-dictionary.json'));
        delete dictionary.reviewed_numeric;
        await writeJSON('choice-dictionary.json',dictionary);
        return await buildWeb({sourceDir:staging,outputDir,historyQuizCsv,emulatorPreview});
    } finally {
        await rm(staging,{recursive:true,force:true});
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === filename) {
    const args = process.argv.slice(2);
    const emulatorPreview = args.at(-1) === '--history-emulator';
    if (emulatorPreview) args.pop();
    const [folder = 'iphone-review', csvPath] = args;
    if (args.length > 2 || !/^iphone-review(?:-[A-Za-z0-9_-]+)?$/.test(folder)) {
        throw Error('Usage: node scripts/build-iphone-preview.mjs [iphone-review-SUFFIX] [question-draft.csv] [--history-emulator]');
    }
    const result = await buildIphonePreview(path.join(project,'dist',folder), csvPath ? await readHistoryQuizCsv(csvPath) : null, { emulatorPreview });
    console.log(`Local iPhone review artifact: dist/${folder} (build ${result.buildId})`);
}
