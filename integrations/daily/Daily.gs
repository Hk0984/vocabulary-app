/** @OnlyCurrentDoc */
// Bound to a private, dedicated spreadsheet. Copy study-progress-core.js as Core.gs.
const columns = ["日付(JST)","総利用秒","無操作秒","アプリ実学習秒","塾実受講秒","参考書・問題集秒","世界史通史秒(外部)","その他秒","科目別秒(JSON)","総学習秒","解答数","正答数","最終同期(JST)","集計状態","世界史通史秒(アプリ内)"];
const zone = 'Asia/Tokyo';

function dailyRow(day, records, usage, synced) {
    const core = globalThis.StudyProgressCore;
    const used = core.usageTotal(usage, day);
    const raw = records.filter(row => row.day === day);
    const rows = core.credited(raw.filter(core.counted));
    const date = core.dateOf(day);
    if (!used && !raw.length) return [date, ...Array(11).fill(''), synced, '未取得', ''];
    const seconds = ms => ms / 1000;
    const bySubject = Object.create(null);
    const external = new Map();
    let app = 0, reading = 0, answered = 0, correct = 0, total = 0;
    for (const row of rows) {
        const ms = row.activeMs;
        total += ms;
        answered += row.answered;
        correct += row.correct;
        bySubject[row.subject] = (bySubject[row.subject] || 0) + ms;
        if (row.source === 'app') {
            app += ms;
            if (row.kind === 'reading') reading += ms;
        } else external.set(row.format, (external.get(row.format) || 0) + ms);
    }
    for (const subject of Object.keys(bySubject)) bySubject[subject] /= 1000;
    const manual = name => seconds(external.get(name) || 0);
    const status = [rows.some(row => row.provisional) ? '未確定・学習途中' : '同期済み分'];
    if (rows.some(row => row.source === 'manual' && !row.spans)) status.push('時刻なし・重複要確認');
    if (!used) status.push('利用未取得');
    if (external.has('外部学習')) status.push('旧記録はその他・要分類');
    return [date, used ? seconds(used.total) : '', used ? seconds(used.idle) : '', seconds(app),
        manual('塾'), manual('参考書・問題集'), manual('世界史通史'), manual('その他') + manual('外部学習'),
        JSON.stringify(bySubject), seconds(total), answered, correct, synced, status.join('／'), seconds(reading)];
}

function fetchJSON(url, body, token) {
    const options = {
        method: 'post', contentType: token ? 'application/json' : 'application/x-www-form-urlencoded',
        payload: token ? JSON.stringify(body) : 'grant_type=refresh_token&refresh_token=' + encodeURIComponent(body.refresh_token),
        headers: token ? { Authorization: 'Bearer ' + token } : {},
        followRedirects: false, muteHttpExceptions: true
    };
    let reply;
    try { reply = UrlFetchApp.fetch(url, options); }
    catch (_) { throw Error('同期先に接続できません'); }
    if (reply.getResponseCode() !== 200) throw Error('同期失敗 HTTP ' + reply.getResponseCode());
    return JSON.parse(reply.getContentText());
}

function decodeField(field) {
    if ('integerValue' in field) return Number(field.integerValue);
    if ('arrayValue' in field) return (field.arrayValue.values || []).map(decodeField);
    if ('booleanValue' in field) return field.booleanValue;
    if ('stringValue' in field) return field.stringValue;
    throw Error('未対応の記録形式');
}

function queryDays(url, token, collectionId, start, end) {
    const fields = collectionId === 'studyUsage' ? ['day', 'spans', 'awake']
        : ['day', 'deleted', 'provisional', 'source', 'spans', 'activeMs', 'kind', 'format', 'answered', 'correct', 'subject'];
    const filter = (op, value) => ({ fieldFilter: { field: { fieldPath: 'day' }, op, value: { integerValue: String(value) } } });
    const query = {
        select: { fields: fields.map(fieldPath => ({ fieldPath })) },
        from: [{ collectionId }], limit: 200,
        where: { compositeFilter: { op: 'AND', filters: [filter('GREATER_THAN_OR_EQUAL', start), filter('LESS_THAN_OR_EQUAL', end)] } },
        orderBy: ['day', '__name__'].map(fieldPath => ({ field: { fieldPath }, direction: 'ASCENDING' }))
    };
    const rows = [];
    for (;;) {
        const response = fetchJSON(url, { structuredQuery: query }, token);
        if (!Array.isArray(response) || !response.length || response.some(r => r.error || (!r.document && !r.readTime))) {
            throw Error('取得未完了');
        }
        const docs = response.filter(r => r.document).map(r => r.document);
        for (const doc of docs) {
            const row = { id: doc.name.split('/').pop() };
            for (const field of fields) if (doc.fields[field]) row[field] = decodeField(doc.fields[field]);
            rows.push(row);
        }
        if (docs.length < query.limit) return rows;
        const last = docs[docs.length - 1];
        query.startAt = { before: false, values: [last.fields.day, { referenceValue: last.name }] };
    }
}

function updateDays(sheet, start, end, read, timestamp) {
    const existing = sheet.getDataRange().getDisplayValues();
    if (JSON.stringify(existing.shift()) !== JSON.stringify(columns)) throw Error('専用シートの見出しを確認してください');
    const dates = new Map(existing.map((row, index) => [row[0], index + 2]));
    if (dates.size !== existing.length || [...dates.keys()].some(key => globalThis.StudyProgressCore.parseDay(key) === null)) {
        throw Error('日付キーが不正または重複しています');
    }
    // Complete both reads before replacing any previous result.
    const records = read('studyProgressRecords'), usage = read('studyUsage');
    for (let day = start; day <= end; day++) {
        const row = dailyRow(day, records, usage, timestamp);
        const index = dates.get(row[0]) || sheet.getLastRow() + 1;
        if (index > sheet.getMaxRows()) sheet.insertRowsAfter(sheet.getMaxRows(), 100);
        sheet.getRange(index, 1).setNumberFormat('@');
        sheet.getRange(index, 1, 1, columns.length).setValues([row]);
    }
}

// Run once in the owner's private bound script. Never log configuration or HTTP responses.
function configureDaily() {
    const input = PropertiesService.getScriptProperties();
    const user = PropertiesService.getUserProperties();
    const sheet = SpreadsheetApp.getActiveSpreadsheet();
    const names = ['PROJECT', 'UID', 'API_KEY', 'REFRESH_TOKEN', 'START_DATE', 'SHEET_ID'];
    const config = Object.fromEntries(names.map(name => [name, input.getProperty(name)]));
    if (!config.REFRESH_TOKEN) throw Error('本人の初期設定が必要です');
    input.deleteProperty('REFRESH_TOKEN');
    if (names.some(name => !config[name]) || sheet.getId() !== config.SHEET_ID ||
        sheet.getSpreadsheetTimeZone() !== zone || globalThis.StudyProgressCore.parseDay(config.START_DATE) === null ||
        JSON.stringify(sheet.getSheetByName('日次実績')?.getDataRange().getDisplayValues()[0]) !== JSON.stringify(columns)) {
        throw Error('初期設定または専用シートを確認してください');
    }
    if (['PROJECT', 'UID', 'SHEET_ID'].some(key => user.getProperty(key) && user.getProperty(key) !== config[key])) {
        throw Error('別アカウントへの切り替えはできません');
    }
    user.setProperties(config);
    refreshAllDays();
}

function refreshAllDays() {
    PropertiesService.getUserProperties().deleteProperty('LAST_DAY');
    syncDaily();
}

function clearDailyAuth() {
    PropertiesService.getUserProperties().deleteProperty('REFRESH_TOKEN');
    PropertiesService.getScriptProperties().deleteProperty('REFRESH_TOKEN');
}

function syncDaily() {
    const lock = LockService.getScriptLock();
    if (!lock.tryLock(1000)) throw Error('同期中。次の実行で再試行します');
    try {
        const props = PropertiesService.getUserProperties();
        const { PROJECT, UID, API_KEY, REFRESH_TOKEN, SHEET_ID, START_DATE, LAST_DAY } = props.getProperties();
        const core = globalThis.StudyProgressCore;
        const now = new Date(), end = core.dayOf(now.getTime()) - 1;
        const first = core.parseDay(START_DATE);
        const sheet = SpreadsheetApp.getActiveSpreadsheet();
        if (!sheet || sheet.getId() !== SHEET_ID || first === null || !PROJECT || !UID || !REFRESH_TOKEN || !API_KEY) {
            throw Error('専用シートと設定を確認してください');
        }

        const monthly = core.dateOf(end + 1).endsWith('-01') && LAST_DAY !== core.dateOf(end);
        const start = monthly ? first : Math.max(first, Math.min(end - 6, (core.parseDay(LAST_DAY) ?? first) + 1));
        const auth = fetchJSON('https://securetoken.googleapis.com/v1/token?key=' + encodeURIComponent(API_KEY),
            { grant_type: 'refresh_token', refresh_token: REFRESH_TOKEN });
        if (!auth.id_token || auth.user_id !== UID) throw Error('本人認証が必要です');
        if (auth.refresh_token) props.setProperty('REFRESH_TOKEN', auth.refresh_token);
        if (end < first) return;
        const url = 'https://firestore.googleapis.com/v1/projects/' + encodeURIComponent(PROJECT)
            + '/databases/(default)/documents/users/' + encodeURIComponent(UID) + ':runQuery';
        updateDays(sheet.getSheetByName('日次実績'), start, end,
            name => queryDays(url, auth.id_token, name, start, end), Utilities.formatDate(now, zone, 'yyyy-MM-dd HH:mm:ss'));
        SpreadsheetApp.flush();
        props.setProperty('LAST_DAY', core.dateOf(end));
    } finally { lock.releaseLock(); }
}

function scheduledDaily() {
    const now = new Date();
    const hour = Utilities.formatDate(now, zone, 'HH');
    if (!['00', '06'].includes(hour)) return;
    const minute = Number(Utilities.formatDate(now, zone, 'mm'));
    const key = Utilities.formatDate(now, zone, 'yyyy-MM-dd-HH') + (hour === '00' && minute >= 20 ? '-late' : '');
    const props = PropertiesService.getUserProperties();
    if (props.getProperty('LAST_RUN') === key) return;
    try {
        syncDaily();
        props.setProperty('LAST_RUN', key);
    } catch (_) {
        // Keep the previous numbers and M timestamp. Mark a failed refresh even after an earlier success.
        const book = SpreadsheetApp.getActiveSpreadsheet();
        if (book?.getId() === props.getProperty('SHEET_ID')) {
            const tab = book.getSheetByName('日次実績');
            const data = tab?.getDataRange().getDisplayValues();
            if (JSON.stringify(data?.[0]) === JSON.stringify(columns)) {
                const core = globalThis.StudyProgressCore;
                const index = data.findIndex(row => row[0] === core.dateOf(core.dayOf(now.getTime()) - 1));
                if (index > 0 && !data[index][13].startsWith('再取得失敗')) {
                    tab.getRange(index + 1, 14).setValue('再取得失敗／' + data[index][13]);
                }
            }
        }
        throw Error('日次同期に失敗しました。設定と実行履歴を確認してください');
    }
}
