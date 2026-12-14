(function (root) {
    'use strict';

    const node = name => document.getElementById('flowV2' + name);
    const settingsKey = 'history-flow-v2-settings';
    const defaultSettings = { unit: [], mode: 'normal', count: '3', area: [], period: [], century: [],
        theme: [], axis: [], difficulty: '', length: '', order: 'random', content: '', autoAdvance: true, quantity: 'items', answers: '20', scope: 'all' };
    const formatLabels = { choice: 'A 個別選択肢型', bank: 'B 共通語群型', causal: 'C 因果関係・文章補充型',
        text: 'D 記述式', ordering: 'E 文章並べ替え型' };
    const catalogSource = root.HistoryFlowV2Catalog;
    const { contentFlags, isCausalAttribute } = catalogSource;
    const themeLabels = { politics: '政治', economics: '経済', society: '社会', religion: '宗教',
        culture: '文化', diplomacy: '外交', trade: '交易', technology: '技術', taxation: '税制',
        institutions: '制度', ideas: '思想', revolution: '革命', war: '戦争' };
    const relationLabels = { chronology: '時系列', cause: '原因', background: '背景', purpose: '目的', result: '結果・影響',
        person_policy: '人物と政策', membership: '所属', contemporary: '同時代', comparison: '比較',
        continuity: '継承・変容', geography: '地理的関係' };

    let catalog, currentPage, renderVersion = 0, reading, run, exerciseState, retryLoad, lastPassageId;
    const attempts = new Map();
    const lastPattern = new Map();
    let savedAttempts = new Map();
    const legacy = { entries: null, pending: null, failed: false };
    let patternFormats = new Map(), formatsPending, formatsLoaded = false;
    const allFormats = ['choice', 'bank', 'causal', 'text', 'ordering', 'contemporary'];
    const longFormats = allFormats.slice(0, 4);
    const studyKey = entry => entry.type ? 'legacy:' + entry.id : entry.id;
    const lastAttempt = entry => attempts.get(studyKey(entry)) || savedAttempts.get(studyKey(entry));
    const editor = node('Editor');
    let demo = root.HistoryFlowDemo;
    let recommended, demoIdentity, historyLoaded = false, demoRequest = 0;

    function element(tag, text, className) {
        const item = document.createElement(tag);
        if (text !== undefined) item.textContent = text;
        if (className) item.className = className;
        return item;
    }

    function button(text, className, action) {
        const control = element('button', text, className);
        control.type = 'button';
        control.addEventListener('click', action);
        return control;
    }

    function focus(item) {
        item.focus({ preventScroll: true });
        item.scrollIntoView({ block: 'nearest' });
    }

    function isCurrent(version) {
        return version === renderVersion && currentPage === pageGeneration;
    }

    function view(name, message = '') {
        if (!name) root.StudyProgress?.pause();
        renderVersion += 1;
        for (const stage of ['Settings', 'Reading', 'Work', 'Summary', 'Chronicle']) {
            const panel = node(stage);
            if (panel) panel.hidden = stage !== name;
        }
        document.body.classList.toggle('study-active', name === 'Work' || name === 'Reading');
        node('Status').textContent = message;
        node('RetryLoad').hidden = true;
        retryLoad = undefined;
        return renderVersion;
    }

    function loadFailed(message, retry) {
        node('Status').textContent = message;
        node('RetryLoad').hidden = false;
        retryLoad = retry;
    }

    function fields() {
        return [...node('Settings').querySelectorAll('select, input[name=autoAdvance]')];
    }

    const selected = name => [...node('Settings').querySelectorAll(`[data-flow-list="${name}"] input:checked`)].map(input => input.value);

    function settings() {
        const values = Object.fromEntries(fields().map(control =>
            [control.name, control.type === 'checkbox' ? control.checked : control.value]));
        const scope = node('Settings').querySelector('[name=flowScope]:checked')?.value ?? 'all';
        const formats = selected('formats');
        return { ...values, scope, formats,
            area: scope === 'area' ? selected('area') : [], unit: scope === 'unit' ? selected('unit') : [],
            period: selected('period'), century: selected('century'), theme: selected('theme'), axis: selected('axis') };
    }

    function updateControls() {
        const values = settings();
        for (const name of ['area', 'unit']) node('Settings').querySelector(`[data-flow-list="${name}"]`).hidden = values.scope !== name;
        node('Formats').hidden = values.mode === 'read';
        node('QuantityMode').hidden = values.mode === 'read';
        node('ItemCount').hidden = values.mode !== 'read' && values.quantity === 'answers';
        node('AnswerCount').hidden = values.mode === 'read' || values.quantity !== 'answers';
        node('ContentSetting').hidden = values.mode === 'read';
        node('AutoAdvanceSetting').hidden = values.mode === 'read';
        const clear = node('ToggleFormats');
        clear.textContent = selected('formats').length === allFormats.length ? '全解除' : '全選択';
        for (const group of node('Settings').querySelectorAll('[data-flow-segments]')) {
            const control = node('Settings').querySelector(`select[name="${group.dataset.flowSegments}"]`);
            for (const item of group.querySelectorAll('button')) item.setAttribute('aria-pressed', String(control.value === item.value));
        }
    }

    function fill(name, items) {
        const control = node('Settings').querySelector(`select[name="${name}"]`);
        control.replaceChildren(...[['', 'すべて'], ...items].map(([value, label]) => {
            const item = element('option', label);
            item.value = value;
            return item;
        }));
    }

    function classificationCodes(field) {
        return new Set([...catalog.entries, ...(legacy.entries ?? [])].flatMap(entry => entry[field].split(';').filter(Boolean)));
    }

    function prepareSettings(previous) {
        const classification = root.HistoryClassification;
        fill('unit', catalog.units.map(unit => [unit.id, unit.title]));
        const areas = classificationCodes('area_codes');
        const regionOptions = [...catalog.regions.values()].filter(region => region.active &&
            [...classification.descendants(catalog.regions, [region.code])].some(code => areas.has(code)));
        fill('area', [...regionOptions.map(region => [region.code, region.label]), ...(areas.has('global') ? [['global', '地域横断']] : [])]);
        const periods = classificationCodes('period_codes');
        fill('period', Object.entries(classification.PERIOD_LABELS).filter(([code]) => periods.has(code)));
        const centuries = [...classificationCodes('century_codes')].sort((a, b) => classification.centuryRange(a)[0] - classification.centuryRange(b)[0]);
        fill('century', centuries.map(code => [code, `${code.startsWith('bce_') ? '紀元前' : '西暦'}${Number(code.split('_')[1])}世紀`]));
        const themes = [...new Set(catalog.entries.flatMap(entry => entry.themes))];
        fill('theme', themes.map(code => [code, Object.hasOwn(themeLabels, code) ? themeLabels[code] : code]));

        let saved = previous;
        if (!saved) {
            try { saved = JSON.parse(root.localStorage.getItem(settingsKey)); }
            catch (_) { saved = null; }
        }
        const old = { area: saved?.area ? [saved.area] : [], unit: saved?.unit ? [saved.unit] : [] };
        const scope = ['all', 'area', 'unit'].includes(saved?.scope) ? saved.scope
            : old.unit.length ? 'unit' : old.area.length ? 'area' : 'all';
        for (const radio of node('Settings').querySelectorAll('[name=flowScope]')) radio.checked = radio.value === scope;
        for (const control of fields()) {
            const value = saved?.[control.name];
            if (control.type === 'checkbox') control.checked = typeof value === 'boolean' ? value : defaultSettings[control.name];
            else if (Object.hasOwn(defaultSettings, control.name)) {
                const fallback = control.name === 'count' && value === '20' ? '10' : defaultSettings[control.name];
                control.value = [...control.options].some(option => option.value === value) ? value : fallback;
            }
        }
        for (const name of ['area', 'unit', 'period', 'century', 'theme', 'axis']) {
            const control = node('Settings').querySelector(`select[name="${name}"]`);
            const group = node('Settings').querySelector(`[data-flow-list="${name}"]`);
            const wanted = Array.isArray(saved?.[name]) ? saved[name] : [saved?.[name]];
            group.replaceChildren(...[...control.options].filter(option => option.value).map(option => {
                const label = element('label', undefined, 'study-check');
                const input = element('input');
                input.type = 'checkbox';
                input.value = option.value;
                input.checked = wanted.includes(option.value);
                label.append(input, option.textContent);
                return label;
            }));
        }
        const migrated = ['mixed', 'cloze'].includes(saved?.format) ? longFormats
            : allFormats.includes(saved?.format) ? [saved.format] : allFormats;
        const wanted = Array.isArray(saved?.formats) ? saved.formats : migrated;
        for (const input of node('Formats').querySelectorAll('input')) input.checked = wanted.includes(input.value);
        updateControls();
    }

    function eligiblePatterns(entry, filters) {
        return entry.patterns.filter(pattern => {
            if (filters.mode === 'read') return true;
            if (filters.difficulty && filters.difficulty !== pattern.difficulty) return false;
            if (filters.content && !(pattern.content & contentFlags[filters.content])) return false;
            const formats = patternFormats.get(entry.id)?.get(pattern.id);
            // An older or unavailable index cannot establish the formats of a mixed pattern.
            const types = formats || (pattern.format === 'mixed' ? longFormats :
                pattern.format === 'choice' && (pattern.content & contentFlags.sentenceChoice) ? ['choice', 'causal'] : [pattern.format]);
            return types.every(type => (filters.formats ?? longFormats).includes(type));
        });
    }

    function usesLegacy(filters) {
        return filters.mode !== 'read' &&
            (filters.formats ?? []).some(type => ['choice', 'text', 'ordering', 'contemporary'].includes(type)) &&
            !filters.unit.length && !filters.theme.length && !filters.axis.length &&
            !filters.length && !filters.difficulty && !filters.content;
    }

    function requestLegacy() {
        if (legacy.entries || legacy.pending || legacy.failed) return;
        legacy.pending = root.HistoryFlowSource.load(catalog.regions, undefined, (url, options) =>
            root.fetch(url, { ...options, signal: AbortSignal.timeout(5000) })).then(({ questions, errors }) => {
            legacy.entries = questions;
            legacy.excluded = errors.length;
            if (currentPage === pageGeneration && !node('Settings').hidden) prepareSettings(settings());
        }).catch(() => { legacy.failed = true; }).finally(() => {
            legacy.pending = null;
            if (!node('Settings').hidden && currentPage === pageGeneration && catalog) refreshSettings();
        });
    }

    function requestFormatIndex() {
        if (formatsPending) return;
        const revisions = new Map(catalog.entries.map(entry => [entry.id, entry.revision]));
        formatsPending = catalogSource.loadReviewIndex().then(entries => {
            patternFormats = new Map(entries.filter(entry => revisions.get(entry.id) === entry.revision)
                .map(entry => [entry.id, new Map(entry.patterns.map(pattern => [pattern.id, [...new Set(pattern.slots.map(slot =>
                    slot.format === 'choice' && isCausalAttribute(slot.attribute) ? 'causal' : slot.format))]]))]));
        }).catch(() => { patternFormats = new Map(); }).finally(() => {
            formatsLoaded = true;
            if (currentPage === pageGeneration && !node('Settings').hidden && catalog) refreshSettings();
        });
    }

    function candidates(filters, includeStudyState = true) {
        const matches = entry => {
            if (includeStudyState && (filters.mode === 'weak' || filters.mode === 'untouched')) {
                const last = lastAttempt(entry);
                if (filters.mode === 'untouched' ? last : !last || last.perfect) return false;
            }
            const areas = (filters.area ?? []).filter(code => code !== 'global');
            const geographic = areas.length && root.HistoryClassification.matches(entry, { areas }, catalog.regions);
            if (filters.area?.length && !geographic && !(filters.area.includes('global') && entry.area_codes === 'global')) return false;
            return root.HistoryClassification.matches(entry, { periods: filters.period ?? [], centuries: filters.century ?? [] }, catalog.regions);
        };
        const long = catalog.entries.filter(entry =>
            (!filters.unit?.length || filters.unit.includes(entry.unit_id)) &&
            (!filters.theme?.length || filters.theme.some(theme => entry.themes.includes(theme))) &&
            (!filters.axis?.length || filters.axis.includes(entry.axis)) &&
            (!filters.length || filters.length === entry.length) && eligiblePatterns(entry, filters).length && matches(entry));
        const older = usesLegacy(filters) ? (legacy.entries ?? []).filter(entry => {
            if (!matches(entry)) return false;
            const formats = entry.type === 'cloze' ? entry.blanks.map(blank => blank.mode === 'choice' ? 'choice' : 'text') : [entry.type];
            return formats.every(format => filters.formats.includes(format));
        }) : [];
        return [...long, ...older];
    }

    function answerSizes(entry, filters) {
        if (entry.type) return [entry.blanks?.length ?? 1];
        return eligiblePatterns(entry, filters).map(pattern => pattern.blank_count);
    }

    function refreshSettings() {
        if (!catalog) return;
        updateControls();
        const values = settings();
        const readingMode = values.mode === 'read';
        const withLegacy = usesLegacy(values);
        if (withLegacy) requestLegacy();
        const subsetOfLong = !readingMode && values.formats.some(format => longFormats.includes(format)) &&
            !longFormats.every(format => values.formats.includes(format));
        if (subsetOfLong) requestFormatIndex();
        const available = candidates(values);
        const patternCount = available.reduce((total, entry) => total + answerSizes(entry, values).length, 0);
        const answerBudget = !readingMode && values.quantity === 'answers' && values.answers !== 'all';
        const ordered = orderEntries(available, values.order === 'random' ? 'registered' : values.order);
        const items = values.count === 'all' ? available.length : Number(values.count);
        const preview = answerBudget ? takeBudget(ordered, entry => answerSizes(entry, values)[0], Number(values.answers))
            : values.quantity === 'answers' && !readingMode ? ordered : ordered.slice(0, items);
        const sizes = preview.map(entry => answerSizes(entry, values));
        const min = sizes.reduce((sum, sizes) => sum + Math.min(...sizes), 0);
        const max = sizes.reduce((sum, sizes) => sum + Math.max(...sizes), 0);
        const message = available.length
            ? `教材 ${available.length}題 · パターン ${patternCount}件 · ${readingMode ? `読む文章 ${preview.length}題` :
                `想定解答 ${min === max ? min : `${min}〜${max}`}件（${preview.length}題）`}`
            : !readingMode && !values.formats.length ? '出題形式を選んでください。'
            : '条件に合う教材がありません。学習方法や範囲を変更してください。';
        const scopeItems = values.scope === 'area' ? values.area : values.scope === 'unit' ? values.unit : [];
        node('SettingsSummary').textContent = [
            scopeItems.length ? `${scopeItems.length}${values.scope === 'area' ? '地域' : '単元'}` : '全範囲',
            readingMode ? `${preview.length}題` : `${values.formats.length}種類の出題形式`,
            !readingMode && values.quantity === 'answers' ? (answerBudget ? `約${values.answers}解答` : '全問') : '',
            { random: 'ランダム', chronological: '通史順', registered: '登録順' }[values.order]
        ].filter(Boolean).join(' ／ ');
        const legacyNote = withLegacy && legacy.pending ? '旧形式の公開教材を確認中です。'
            : withLegacy && legacy.failed ? '旧形式の公開教材を取得できませんでした。再試行できます。'
            : withLegacy && legacy.excluded ? `形式が不正な公開教材を ${legacy.excluded} 件除外しました。`
            : !readingMode && !withLegacy ? '選択した形式・分類に合わない旧形式は出題対象外です。' : '';
        node('Availability').textContent = [message, legacyNote].filter(Boolean).join(' ');
        node('Status').textContent = '';
        node('OrderingRetry').hidden = !withLegacy || !legacy.failed;
        node('Start').disabled = !available.length || (withLegacy && Boolean(legacy.pending)) || (subsetOfLong && !formatsLoaded) ||
            (values.scope === 'area' && !values.area.length) || (values.scope === 'unit' && !values.unit.length);
        if ((values.scope === 'area' && !values.area.length) || (values.scope === 'unit' && !values.unit.length)) {
            node('Availability').textContent = '範囲を指定する項目を選んでください。';
        }
        const scope = node('StudyScope');
        scope.hidden = values.mode !== 'weak' && values.mode !== 'untouched';
        scope.textContent = historyLoaded ? '長文は直近90日・最大90試行と今回の解答を使用します。旧形式はセッション内の記録です。'
            : '苦手と未演習は、このセッション内の記録から判定します。';
    }

    function resetEditor() {
        editor.hidden = true;
    }

    function clearStudyView() {
        root.StudyProgress?.finish();
        reading = undefined;
        run = undefined;
        exerciseState = undefined;
        resetEditor();
        for (const name of ['ReadingText', 'Passage', 'Options', 'ReviewBody']) node(name).replaceChildren();
        node('Input').value = '';
        node('BlankNav').replaceChildren();
    }

    function openSettings() {
        clearStudyView();
        view('Settings');
        refreshSettings();
        focus(node('Title'));
    }

    async function loadCatalog() {
        const version = view('', '長文教材の一覧を読み込んでいます…');
        try {
            const loaded = await root.HistoryFlowV2Catalog.load();
            if (!isCurrent(version)) return;
            catalog = loaded;
            prepareSettings();
            openSettings();
        } catch (_) {
            if (isCurrent(version)) loadFailed('長文教材の一覧を読み込めませんでした。接続を確認してください。', loadCatalog);
        }
    }

    function open() {
        root.showPage('flowV2Page');
        currentPage = pageGeneration;
        clearStudyView();
        attempts.clear();
        lastPattern.clear();
        lastPassageId = undefined;
        catalog = undefined;
        demo?.open?.();
        loadCatalog();
    }

    function orderEntries(entries, order) {
        if (order === 'random') return root.HistoryFlow.shuffle(entries);
        if (order !== 'chronological') return [...entries];
        const firstYear = entry => {
            try { return Math.min(...root.HistoryClassification.parseRanges(entry.time_ranges).map(([year]) => year)); }
            catch (_) { return Infinity; }
        };
        return entries.map(entry => ({ entry, year: firstYear(entry) }))
            .sort((a, b) => a.year === b.year ? 0 : a.year - b.year).map(item => item.entry);
    }

    function takeBudget(entries, size, target) {
        const result = [];
        let answers = 0;
        for (const entry of entries) {
            const total = answers + size(entry);
            if (result.length && total > target && total - target > target - answers) break;
            result.push(entry);
            answers = total;
            if (answers >= target) break;
        }
        return result;
    }

    function paragraphs(target, prose) {
        target.replaceChildren(...prose.split(/\n[ \t]*\n(?:[ \t]*\n)*/).map(part => element('p', part)));
    }

    const chronicle = root.StudyChronicle;
    let delivery = { rows: [], viewed: new Set() };

    function showChronicleStore(state) {
        delivery = { rows: state?.chronicles ?? [], viewed: new Set(state?.chronicleViewed ?? []) };
        drawChronicle();
        const source = state?.chronicleSheet;
        node('ChronicleSheetUrl').value = source ? 'https://docs.google.com/spreadsheets/d/' + source.id + '/edit#gid=' + source.gid : '';
        node('ChronicleSheetRefresh').disabled = !source;
        node('ChronicleSheetDisconnect').disabled = !source;
        node('ChronicleSheetStatus').textContent = source?.checkedAt
            ? '最終取得 ' + new Date(source.checkedAt).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' }) : '';
    }

    async function refreshChronicleSheet(account, version, force = false) {
        if (force && isCurrent(version) && isCurrentAccount(account)) {
            node('ChronicleSheetStatus').textContent = navigator.onLine === false
                ? 'オフラインです。保存済みの教材を表示します。' : '配信シートを確認しています…';
        }
        try {
            const state = await syncChronicleSheet(account, force);
            if (state && isCurrent(version) && isCurrentAccount(account)) showChronicleStore(state);
        } catch (error) {
            if (isCurrent(version) && isCurrentAccount(account)) {
                node('ChronicleSheetStatus').textContent = error.message + ' 保存済みの教材は引き続き開けます。';
            }
        }
    }

    function drawChronicle() {
        const visited = new Set([...delivery.viewed, ...(root.StudyProgress?.chronicleViewed?.() ?? [])]);
        const rows = chronicle.list(delivery.rows, visited, {
            day: root.StudyProgressCore.dayOf(Date.now()), status: node('ChronicleFilter').value,
            query: node('ChronicleSearch').value, order: node('ChronicleOrder').value
        });
        node('ChronicleList').replaceChildren(...rows.map((item, index) => {
            const row = element('div', undefined, 'study-list-row');
            row.append(button(item.title, 'study-link', () => {
                reading = { entries: rows, index, delivery: true };
                root.StudyProgress?.start('flow');
                readDelivery();
            }), element('small', `${item.date}・第${item.number}回・${item.unit}・${visited.has(item.id) ? '閲覧済み' : '未閲覧'}`));
            return row;
        }));
        if (!rows.length) node('ChronicleList').append(element('p', '表示できる配信教材はありません。'));
    }

    async function openChronicle() {
        const account = captureAccountContext();
        if (!account.uid || currentUser.isAnonymous) {
            root.showPage('authPage');
            return;
        }
        root.showPage('flowV2Page');
        currentPage = pageGeneration;
        clearStudyView();
        const version = view('Chronicle');
        node('ChronicleInput').value = '';
        node('ChronicleStatus').textContent = '端末の教材を読み込んでいます…';
        node('ChronicleList').replaceChildren();
        try {
            const state = await studyWorkspace.account(account.uid);
            if (!isCurrent(version) || !isCurrentAccount(account)) return;
            showChronicleStore(state);
            node('ChronicleStatus').textContent = '';
            if (state?.chronicleSheet) void refreshChronicleSheet(account, version);
        } catch (_) {
            if (isCurrent(version) && isCurrentAccount(account)) node('ChronicleStatus').textContent = 'この端末の教材を開けません。';
        }
    }

    async function showDeliveryLinks(entry, version) {
        const target = node('ReadRelated');
        const account = captureAccountContext();
        const append = control => {
            if (!isCurrent(version) || !isCurrentAccount(account)) return;
            target.append(control);
            target.hidden = false;
        };
        const classified = row => entry.historyContext && row.period_codes?.split(';').includes(entry.historyContext.period) &&
            row.area_codes?.split(';').includes(entry.historyContext.area);
        if (entry.qa.length) void root.loadHistoryQuestions().then(rows => {
            const questions = rows.filter(row => entry.qa.includes(row.id) && classified(row));
            if (questions.length) append(button(`関連する世界史一問一答（${questions.length}問）`, 'secondary-button', () => {
                selectedSheet = 'history_questions';
                void root.startHistoryQuiz({ questions, count: questions.length, order: 'registered' });
            }));
        }).catch(() => {});
        if (entry.flow.length && (entry.unitId || entry.historyContext)) void catalogSource.load().then(async loaded => {
            const older = entry.historyContext && entry.flow.some(id => !loaded.entries.some(row => row.id === id))
                ? (await root.HistoryFlowSource.load(loaded.regions).catch(() => ({}))).questions ?? [] : [];
            const matches = [...loaded.entries.filter(row => row.unit_id === entry.unitId), ...older.filter(classified)]
                .filter(row => entry.flow.includes(row.id));
            if (matches.length) append(button(`関連する世界史の流れ（${matches.length}題）`, 'secondary-button', () => {
                catalog = loaded;
                beginRun(matches, { ...defaultSettings, formats: allFormats, count: String(matches.length) });
            }));
        }).catch(() => {});
    }

    function readDelivery() {
        const account = captureAccountContext();
        const entry = reading.entries[reading.index];
        node('ReadingTitle').textContent = entry.title;
        paragraphs(node('ReadingText'), entry.body);
        node('ReadingText').prepend(element('p', [entry.date, `第${entry.number}回`, entry.period, entry.region, entry.unit].join(' · ')));
        const sources = element('ul');
        sources.append(...entry.sources.map(source => element('li', source)));
        node('ReadingText').append(section('出典・参照情報', sources));
        node('ReadPractice').hidden = true;
        node('ReadRelated').replaceChildren();
        node('ReadRelated').hidden = true;
        node('ReadPrev').disabled = reading.index === 0;
        node('ReadNext').disabled = reading.index + 1 >= reading.entries.length;
        node('ReadingPosition').textContent = `${reading.index + 1} / ${reading.entries.length} 題`;
        node('ReadingProgress').max = reading.entries.length;
        node('ReadingProgress').value = reading.index + 1;
        const version = view('Reading');
        root.StudyProgress?.present({ kind: 'reading', format: chronicle.format, subject: entry.subject,
            material: entry.title, genre: chronicle.key(entry.id), unit: entry.unit }, { original: entry.id });
        delivery.viewed.add(entry.id);
        void studyWorkspace.account(account.uid, state => {
            state.chronicleViewed = [...new Set([...(state.chronicleViewed ?? []), entry.id])];
        }).catch(() => {
            if (isCurrent(version) && isCurrentAccount(account)) node('Status').textContent = '端末に閲覧状態を保存できませんでした。';
        });
        void showDeliveryLinks(entry, version);
        focus(node('ReadingTitle'));
    }

    async function readCurrent() {
        if (reading.delivery) return readDelivery();
        const version = view('', '長文を読み込んでいます…');
        const entry = reading.entries[reading.index];
        try {
            const passage = await root.HistoryFlowV2Catalog.loadPassage(entry);
            if (!isCurrent(version)) return;
            node('ReadingTitle').textContent = passage.title;
            node('ReadPractice').hidden = false;
            if (node('ReadRelated')) node('ReadRelated').hidden = true;
            paragraphs(node('ReadingText'), root.HistoryFlowV2.completed(passage));
            node('ReadPrev').disabled = reading.index === 0;
            node('ReadNext').disabled = reading.index === reading.entries.length - 1;
            node('ReadingPosition').textContent = `${reading.index + 1} / ${reading.entries.length} 題`;
            node('ReadingProgress').max = reading.entries.length;
            node('ReadingProgress').value = reading.index + 1;
            const notes = [];
            if (passage.timeline?.length) {
                const timeline = element('ol');
                timeline.append(...[...passage.timeline].sort((a, b) => a.year - b.year).map(event => element('li', `${yearLabel(event.year)} · ${event.label}`)));
                notes.push(section('年表', timeline));
            }
            const relations = passage.relationships?.filter(relation => relation.label) || [];
            if (relations.length) {
                const list = element('ul');
                list.append(...relations.map(relation => element('li', `${relationLabels[relation.type]} · ${relation.label}`)));
                notes.push(section('歴史知識のつながり', list));
            }
            node('ReadingText').append(...notes);
            view('Reading');
            logStudy(entry, 'reading', '通史');
            focus(node('ReadingTitle'));
        } catch (_) {
            if (isCurrent(version)) loadFailed('長文を読み込めませんでした。接続を確認してください。', readCurrent);
        }
    }

    function beginReading() {
        const filters = settings();
        const available = candidates({ ...filters, mode: 'read' }, false);
        const entries = orderEntries(available, filters.order).slice(0, filters.count === 'all' ? available.length : Number(filters.count));
        if (!entries.length) return;
        reading = { entries, index: 0, filters };
        root.StudyProgress?.start('flow');
        readCurrent();
    }

    function beginRun(entries, filters, { review = false, patternId, mode = review ? 'retry' : filters.mode } = {}) {
        const ordered = orderEntries(entries, filters.order);
        if (filters.order === 'random' && ordered.length > 1 && studyKey(ordered[0]) === lastPassageId) {
            [ordered[0], ordered[1]] = [ordered[1], ordered[0]];
        }
        const seed = Math.random();
        const plan = ordered.map(entry => {
            const proposed = { entry, patternId, seed: `${seed}:${studyKey(entry)}:${entry.revision}`,
                previousId: lastPattern.get(entry.id), preferredBlankIds: review || filters.mode === 'weak'
                    ? lastAttempt(entry)?.missedBlankIds || [] : [] };
            if (!entry.type && !proposed.patternId && filters.quantity === 'answers' && filters.answers !== 'all') {
                const patterns = eligiblePatterns(entry, filters);
                const alternatives = patterns.filter(pattern => pattern.id !== proposed.previousId);
                const pool = alternatives.length ? alternatives : patterns;
                proposed.patternId = pool[Math.floor(root.HistoryFlowV2.seededRandom(proposed.seed + ':pattern')() * pool.length)]?.id;
            }
            return proposed;
        });
        const wholeRun = review || mode === 'retry' || mode === 'long_review';
        const count = filters.count === 'all' ? plan.length : Number(filters.count);
        const chosen = wholeRun ? plan : filters.quantity === 'answers'
            ? (filters.answers === 'all' ? plan : takeBudget(plan, item => item.entry.type ? item.entry.blanks?.length ?? 1 :
                item.entry.patterns.find(pattern => pattern.id === item.patternId)?.blank_count ?? 1, Number(filters.answers)))
            : plan.slice(0, count);
        if (!chosen.length) return;
        reading = undefined;
        run = { plan: chosen, filters, mode, index: 0, completed: [] };
        root.StudyProgress?.start('flow');
        loadExercise();
    }

    async function loadExercise() {
        const { entry, seed, previousId, preferredBlankIds, patternId } = run.plan[run.index];
        if (entry.type === 'ordering') {
            startOrdering(entry, seed);
            return;
        }
        if (entry.type === 'contemporary') {
            startContemporary(entry, seed);
            return;
        }
        if (entry.type === 'cloze') {
            startLegacyCloze(entry, seed);
            return;
        }
        const version = view('', '演習の長文を読み込んでいます…');
        try {
            const engine = root.HistoryFlowV2;
            const passage = await root.HistoryFlowV2Catalog.loadPassage(entry);
            if (!isCurrent(version)) return;
            const allowed = new Set(eligiblePatterns(entry, run.filters).map(item => item.id));
            const pool = passage.patterns.filter(item => allowed.has(item.id));
            const pattern = patternId ? pool.find(item => item.id === patternId && item.reviewed) :
                engine.selectPattern({ ...passage, patterns: pool }, {
                previousId, preferredBlankIds,
                rng: engine.seededRandom(seed + ':pattern')
            });
            if (!pattern) throw new Error('出題パターンが見つかりません。');
            const exercise = engine.compile(passage, pattern.id, engine.seededRandom(seed + ':choices'));
            lastPattern.set(entry.id, pattern.id);
            lastPassageId = entry.id;
            exerciseState = { exercise, answers: Object.create(null), blanks: new Map(), numbers: new Map(),
                attributes: new Map(passage.blanks.map(blank => [blank.id, blank.attribute])),
                active: null, grade: null, composing: false, ticket: demo?.capture() };
            renderExercise();
        } catch (_) {
            if (isCurrent(version)) loadFailed('演習の長文を読み込めませんでした。接続を確認してください。', loadExercise);
        }
    }

    function exerciseHeading(entry, title) {
        const areas = entry.area_codes.split(';').map(code => catalog.regions.get(code)?.label ||
            (code === 'global' ? '地域横断' : code));
        const unit = catalog.units.find(item => item.id === entry.unit_id)?.title;
        const themes = entry.themes?.map(code => themeLabels[code] || code) ?? [];
        node('Context').textContent = [...new Set([...areas, unit, ...themes].filter(Boolean))].join(' · ');
        node('Position').textContent = `${run.index + 1} / ${run.plan.length} 題`;
        node('RunProgress').max = run.plan.length;
        node('RunProgress').value = run.index + 1;
        node('Contemporary').hidden = true;
        node('WorkTitle').textContent = title;
        node('SlotMeter').hidden = entry.type === 'ordering' || entry.type === 'contemporary';
        node('StudySave').textContent = '';
        node('Review').hidden = true;
    }

    function logStudy(entry, kind, format, blanks = 0) {
        const unit = catalog.units.find(item => item.id === entry.unit_id)?.title;
        root.StudyProgress?.present({ kind, format, subject: '世界史',
            material: entry.type ? '世界史の流れ（旧形式）' : '世界史の流れ 2.0', genre: '世界史の流れ', unit },
            { blanks, original: kind === 'quiz' ? '' : studyKey(entry) });
    }

    function renderSegments(target, segments, makeBlank) {
        let paragraph = element('p');
        target.replaceChildren(paragraph);
        for (const segment of segments) {
            if (typeof segment !== 'string') {
                paragraph.append(makeBlank(segment));
                continue;
            }
            const parts = segment.split(/\n[ \t]*\n(?:[ \t]*\n)*/);
            for (const [index, part] of parts.entries()) {
                if (index) {
                    paragraph = element('p');
                    target.append(paragraph);
                }
                paragraph.append(document.createTextNode(part));
            }
        }
    }

    function renderExercise() {
        const { exercise, blanks, numbers } = exerciseState;
        exerciseHeading(exercise.passage, exercise.passage.title);
        node('Workspace').hidden = false;
        node('Ordering').hidden = true;
        node('Progress').max = exercise.blanks.length;
        resetEditor();
        renderSegments(node('Passage'), exercise.segments, segment => {
            const control = button('', 'flow-v2-blank', () => {
                selectBlank(segment);
                focus(node('EditorTitle'));
            });
            control.dataset.blankId = segment.id;
            control.setAttribute('aria-controls', editor.id);
            blanks.set(segment.id, control);
            return control;
        });
        const navigation = exercise.blanks.map(blank => {
            const number = button(String(blank.ordinal), 'flow-v2-blank-number', () => selectBlank(blank));
            number.dataset.ordinal = String(blank.ordinal);
            number.setAttribute('aria-controls', editor.id);
            numbers.set(blank.id, number);
            return number;
        });
        node('BlankNav').replaceChildren(...navigation);
        selectBlank(exercise.blanks[0]);
        view('Work');
        const types = new Set(exercise.blanks.map(blank => blank.format === 'choice' &&
            isCausalAttribute(exerciseState.attributes.get(blank.id) ?? '') ? 'causal' : blank.format));
        logStudy(run.plan[run.index].entry, 'long', types.size === 1 ? formatLabels[[...types][0]] : '混合形式', exercise.blanks.length);
        focus(node('WorkTitle'));
    }

    function saveAnswer(value, advance = false) {
        const { active, answers, grade } = exerciseState;
        if (grade) return;
        if (value) answers[active.id] = value;
        else delete answers[active.id];
        if (advance && value.trim() && run.filters.autoAdvance && findUnanswered(false)) {
            node('EditorTitle').focus({ preventScroll: true });
            return;
        }
        refreshAnswers();
    }

    function refreshAnswers() {
        const { exercise, active, answers, blanks, numbers, composing } = exerciseState;
        let answered = 0;
        for (const blank of exercise.blanks) {
            const value = (answers[blank.id] || '').trim();
            if (value) answered += 1;
            const control = blanks.get(blank.id);
            const number = numbers.get(blank.id);
            for (const item of [control, number]) {
                item.setAttribute('aria-pressed', String(blank.id === active.id));
                item.dataset.answered = String(Boolean(value));
            }
            if (control.dataset.value !== value) {
                control.dataset.value = value;
                control.setAttribute('aria-label', `空欄 ${blank.ordinal}、${value || '未解答'}`);
                control.replaceChildren(element('span', `［${blank.ordinal}］`, 'flow-v2-blank-index'));
                if (value) control.append(document.createTextNode(' ' + value));
                number.textContent = String(blank.ordinal) + (value ? '✓' : '');
                number.setAttribute('aria-label', `空欄 ${blank.ordinal}、${value ? '解答済み' : '未解答'}`);
            }
        }
        for (const option of node('Options').children) {
            const value = option.dataset.choice;
            const taken = active.format === 'bank' ? exercise.blanks.filter(blank =>
                blank.format === 'bank' && blank.id !== active.id && answers[blank.id] === value) : [];
            option.disabled = taken.length > 0 && !exercise.pattern.allow_reuse;
            option.setAttribute('aria-pressed', String(answers[active.id] === value));
            const hint = option.querySelector('.flow-v2-used');
            hint.hidden = !taken.length;
            hint.textContent = taken.length ? `空欄 ${taken.map(blank => blank.ordinal).join('・')} で使用済み` : '';
        }
        const answerCount = `解答済み ${answered} / ${exercise.blanks.length} 空欄`;
        if (node('Answered').textContent !== answerCount) node('Answered').textContent = answerCount;
        node('Progress').value = answered;
        node('Clear').disabled = composing || !answers[active.id];
        node('Submit').disabled = composing || answered !== exercise.blanks.length;
        node('InputConfirm').disabled = composing || !(answers[active.id] || '').trim();
        node('FindUnanswered').disabled = answered === exercise.blanks.length;
    }

    function selectBlank(blank) {
        const state = exerciseState;
        if (!state || state.grade || !blank || state.active?.id === blank.id) return;
        // A tap can end composition before WebKit dispatches the pending input event.
        if (state.composing) {
            node('Input').blur();
            if (state.composing) saveAnswer(node('Input').value);
        }
        state.composing = false;
        state.active = blank;
        const choices = blank.format === 'bank' ? state.exercise.bank : blank.choices || [];
        const options = node('Options');
        const sentence = blank.format === 'choice' && isCausalAttribute(state.attributes.get(blank.id) ?? '');
        options.classList.toggle('is-long', sentence || choices.some(value => value.length > 26 || value.includes('\n')));
        options.replaceChildren(...choices.map(choice => {
            const option = button(choice, 'flow-v2-choice', () => saveAnswer(choice, true));
            option.dataset.choice = choice;
            option.append(element('span', '', 'flow-v2-used'));
            return option;
        }));
        node('InputLabel').hidden = blank.format !== 'text';
        node('InputConfirm').hidden = blank.format !== 'text';
        node('Input').value = state.answers[blank.id] || '';
        node('EditorTitle').textContent = `空欄 ${blank.ordinal} · ${formatLabels[sentence ? 'causal' : blank.format]}`;
        const hint = node('EditorHint');
        hint.hidden = blank.format !== 'bank';
        hint.textContent = state.exercise.pattern.allow_reuse ? '語群の語句は複数の空欄に使えます。' : '語群の語句はそれぞれ1回使えます。';
        editor.hidden = false;
        refreshAnswers();
        const control = state.blanks.get(blank.id);
        if (control && !node('Work').hidden) control.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        node('BlankPrev').disabled = blank.ordinal === 1;
        node('BlankNext').disabled = blank.ordinal === state.exercise.blanks.length;
    }

    function findUnanswered(moveFocus = true) {
        const { exercise, active, answers } = exerciseState;
        const blanks = exercise.blanks;
        const index = blanks.indexOf(active);
        const next = [...blanks.slice(index + 1), ...blanks.slice(0, index + 1)]
            .find(blank => !(answers[blank.id] || '').trim());
        if (!next) return false;
        selectBlank(next);
        if (moveFocus) focus(node('EditorTitle'));
        return true;
    }

    function startLegacyCloze(entry, seed) {
        const random = root.HistoryFlowV2.seededRandom(seed);
        const session = root.HistoryFlow.session([entry], random);
        const blanks = entry.blanks.map((blank, index) => ({
            id: blank.id, ordinal: index + 1, format: blank.mode === 'choice' ? 'choice' : 'text',
            choices: blank.choices && root.HistoryFlow.shuffle(blank.choices, random).map(choice => choice.text)
        }));
        const byId = new Map(blanks.map(blank => [blank.id, blank]));
        const segments = entry.question.split(/\{([^{}]+)\}/).map((part, index) => index % 2 ? byId.get(part) : part);
        exerciseState = { exercise: { passage: { ...entry, title: '複数空欄補充' }, pattern: {}, segments, blanks },
            legacy: session, answers: Object.create(null), blanks: new Map(), numbers: new Map(),
            attributes: new Map(), active: null, grade: null, composing: false };
        lastPassageId = studyKey(entry);
        renderExercise();
    }

    function gradeLegacyCloze(state) {
        const { legacy: session, exercise, answers } = state;
        const payload = session.current.blanks.map(blank => blank.mode === 'choice'
            ? blank.choices.find(choice => choice.text === answers[blank.id])?.id ?? '' : answers[blank.id] ?? '');
        const perfect = session.submit(payload);
        if (perfect === null) return null;
        const { points, total, results } = session.lastGrade;
        return { correct: points, total, perfect, results: exercise.blanks.map(({ id }, index) => {
            const blank = session.current.blanks[index];
            return { id, correct: results[index], given: answers[id],
                answer: blank.choices?.find(choice => choice.correct).text ?? blank.accepted[0] };
        }) };
    }

    function startContemporary(entry, seed) {
        const session = root.HistoryFlow.session([entry], root.HistoryFlowV2.seededRandom(seed));
        const state = exerciseState = { session, grade: null };
        lastPassageId = studyKey(entry);
        exerciseHeading(entry, '同時代判定');
        node('Workspace').hidden = true;
        node('Ordering').hidden = true;
        node('Contemporary').hidden = false;
        node('FQuestion').textContent = entry.question;
        const choices = node('FChoices');
        const options = session.options();
        root.StudyUI.choices(choices, options.map(option => option.text));
        node('FNext').disabled = true;
        node('FNext').textContent = run.index + 1 === run.plan.length ? '演習結果を見る' : '次の問題へ';
        node('FFeedback').replaceChildren();
        choices.replaceChildren(...options.map(item => button(item.text, 'choice', event => {
            if (state !== exerciseState || state.grade) return;
            const perfect = session.submit(item.id);
            root.StudyProgress?.grade(perfect);
            state.grade = { perfect };
            const answer = options.find(option => option.id === entry.answer).text;
            attempts.set(studyKey(entry), { perfect });
            run.completed.push({ entry, perfect, correct: Number(perfect), total: 1, correction: answer });
            [...choices.children].forEach((choice, index) => {
                choice.disabled = true;
                choice.classList.toggle('correct', options[index].id === entry.answer);
                choice.classList.toggle('incorrect', choice === event.currentTarget && !perfect);
            });
            event.currentTarget.classList.add('quiz-selected');
            node('FFeedback').append(element('h4', perfect ? '正解' : '不正解'),
                element('p', `あなたの解答 ${item.text}`), element('p', `正答 ${answer}`),
                section('解説', element('p', entry.explanation)));
            node('FNext').disabled = false;
            node('FFeedback').scrollIntoView({ block: 'nearest' });
        })));
        view('Work');
        logStudy(entry, 'quiz', '同時代判定');
        focus(node('WorkTitle'));
    }

    function startOrdering(entry, seed) {
        const session = root.HistoryFlow.session([entry], root.HistoryFlowV2.seededRandom(seed));
        const initial = session.options();
        if (initial.every((item, index) => item.id === entry.answer[index])) initial.push(initial.shift());
        exerciseState = { session, initial, ordered: [...initial], grade: null };
        lastPassageId = studyKey(entry);
        exerciseHeading(entry, entry.question);
        node('Workspace').hidden = true;
        node('Ordering').hidden = false;
        node('OrderFeedback').textContent = '';
        renderOrdering();
        view('Work');
        logStudy(entry, 'quiz', '並べ替え');
        focus(node('WorkTitle'));
    }

    function renderOrdering() {
        const { ordered } = exerciseState;
        const rows = ordered.map((event, index) => {
            const row = element('li');
            row.dataset.orderIndex = index;
            row.append(element('p', event.text));
            const handle = element('span', '⠿', 'order-handle');
            handle.setAttribute('aria-hidden', 'true');
            row.append(handle);
            handle.addEventListener('pointerdown', startDrag => {
                if (startDrag.button !== 0) return;
                handle.setPointerCapture(startDrag.pointerId);
                row.classList.add('is-dragging');
                handle.addEventListener('lostpointercapture', () => row.classList.remove('is-dragging'), { once: true });
            });
            handle.addEventListener('pointerup', drop => {
                if (!handle.hasPointerCapture(drop.pointerId)) return;
                const target = document.elementFromPoint(drop.clientX, drop.clientY)?.closest('[data-order-index]');
                if (!target || !node('OrderRows').contains(target)) return;
                const destination = Number(target.dataset.orderIndex);
                if (destination === index) return;
                ordered.splice(destination, 0, ordered.splice(index, 1)[0]);
                renderOrdering();
                node('OrderFeedback').textContent = `${index + 1}番を${destination + 1}番へ移動しました。`;
            });
            const controls = element('div', undefined, 'flow-v2-order-controls');
            for (const [delta, label] of [[-1, '↑ 上へ'], [1, '↓ 下へ']]) {
                const adjacent = index + delta;
                const move = button(label, 'secondary-button', () => {
                    [ordered[index], ordered[adjacent]] = [ordered[adjacent], ordered[index]];
                    renderOrdering();
                    const buttons = node('OrderRows').children[adjacent].querySelectorAll('button');
                    const direction = delta === -1 ? 0 : 1;
                    (buttons[direction].disabled ? buttons[1 - direction] : buttons[direction]).focus({ preventScroll: true });
                    node('OrderFeedback').textContent = `${index + 1}番の説明文を${adjacent + 1}番へ移動しました。`;
                });
                move.disabled = adjacent < 0 || adjacent >= ordered.length;
                move.setAttribute('aria-label', `${index + 1}番を${delta === -1 ? '上' : '下'}へ移動`);
                controls.append(move);
            }
            row.append(controls);
            return row;
        });
        node('OrderRows').replaceChildren(...rows);
    }

    function gradeOrdering() {
        const { session, ordered, grade } = exerciseState;
        if (grade) return;
        const entry = session.current;
        const perfect = session.submit(ordered.map(item => item.id));
        if (perfect === null) return;
        exerciseState.grade = { perfect };
        root.StudyProgress?.grade(perfect);
        attempts.set(studyKey(entry), { perfect });
        run.completed.push({ entry, perfect, correct: Number(perfect), total: 1,
            correction: entry.answer.map(id => entry.events.find(event => event.id === id).text).join(' → ') });
        node('ReviewTitle').textContent = perfect ? '並べ替え 1 / 1 正解 · 完全正答' : '並べ替え 0 / 1 正解';
        const asList = events => {
            const list = element('ol', undefined, 'flow-v2-order-solution');
            list.append(...events.map(event => element('li', event.text)));
            return list;
        };
        const correct = entry.answer.map(id => entry.events.find(item => item.id === id));
        node('ReviewBody').replaceChildren(section('正しい並び順', asList(correct)), section('あなたの並び順', asList(ordered)),
            section('解説', element('p', entry.explanation)));
        finishReview(false);
    }

    function section(title, child) {
        const panel = element('section', undefined, 'flow-v2-panel');
        panel.append(element('h5', title), child);
        return panel;
    }

    function yearLabel(year) {
        return `${year < 0 ? '紀元前' : '西暦'}${Math.abs(year)}年`;
    }

    function linkedQuestions(ids) {
        const container = element('div');
        const loadButton = button('関連する世界史一問一答を表示', 'secondary-button', async () => {
            const version = renderVersion;
            const status = element('p', '関連する問題を読み込んでいます…', 'flow-v2-note');
            status.setAttribute('role', 'status');
            container.replaceChildren(status);
            try {
                const questions = await root.loadHistoryQuestions();
                if (!isCurrent(version)) return;
                const relevant = new Set(ids.map(String));
                const found = questions.filter(question => relevant.has(String(question.id)));
                if (!found.length) {
                    status.textContent = '関連する公開問題は現在ありません。';
                    return;
                }
                const details = found.map(question => {
                    const panel = element('details', undefined, 'flow-v2-related');
                    panel.append(element('summary', question.question), element('strong', question['choice' + question.answer]),
                        element('p', question.explanation));
                    return panel;
                });
                container.replaceChildren(...details);
                container.append(button('関連する一問一答を解く', 'secondary-button',
                    () => root.startHistoryQuiz({ questions: found, count: found.length })));
                focus(details[0].querySelector('summary'));
            } catch (_) {
                if (!isCurrent(version)) return;
                status.textContent = '関連する問題を読み込めませんでした。';
                container.append(loadButton);
            }
        });
        container.append(loadButton);
        return section('関連する世界史一問一答', container);
    }

    function renderGrade(grade) {
        const { exercise } = exerciseState;
        const passage = exercise.passage;
        node('ReviewTitle').textContent = `空欄 ${grade.correct} / ${grade.total} 正解 · ${grade.perfect ? '完全正答' : '部分点'}`;
        const details = element('ol', undefined, 'flow-v2-review-list');
        for (const result of grade.results) {
            const item = element('li');
            item.dataset.correct = String(result.correct);
            item.append(element('strong', result.correct ? '正解' : '不正解'),
                element('p', `あなたの解答 ${result.given}`), element('p', `正答 ${result.answer}`));
            if (result.explanation) item.append(element('p', result.explanation));
            if (result.distractorExplanation) item.append(element('p', result.distractorExplanation));
            details.append(item);
        }
        const finished = element('div', undefined, 'flow-v2-prose');
        const results = new Map(grade.results.map(result => [result.id, result]));
        renderSegments(finished, exercise.segments, blank => {
            const result = results.get(blank.id);
            const mark = element('mark', `［${blank.ordinal} ${result.correct ? '✓' : '×'}］${result.answer}`, 'flow-v2-corrected');
            mark.dataset.correct = String(result.correct);
            mark.setAttribute('aria-label', `空欄 ${blank.ordinal}、${result.correct ? '正解' : '不正解'}。正答 ${result.answer}`);
            return mark;
        });
        const reviewBody = node('ReviewBody');
        reviewBody.replaceChildren(section('正解を埋めた本文', finished), section('空欄ごとの解説', details),
            section(exerciseState.legacy ? '解説' : '長文全体の解説', element('p', passage.explanation)));

        if (passage.timeline?.length) {
            const timeline = element('ol', undefined, 'flow-v2-timeline');
            for (const event of [...passage.timeline].sort((a, b) => a.year - b.year)) {
                timeline.append(element('li', `${yearLabel(event.year)} · ${event.label}`));
            }
            reviewBody.append(section('年表', timeline));
        }
        const relations = passage.relationships?.filter(relation => relation.label) || [];
        const causal = relations.filter(relation => ['cause', 'background', 'purpose', 'result'].includes(relation.type));
        if (causal.length) {
            const names = new Map(passage.blanks.flatMap(blank => (blank.knowledge_ids || []).map(id => [id, blank.answer])));
            const diagram = element('ul', undefined, 'flow-v2-relations');
            const endpoints = { cause: ['原因', '結果'], background: ['背景', '事象'],
                purpose: ['行動', '目的'], result: ['事象', '結果・影響'] };
            for (const relation of causal) {
                const row = element('li');
                const pair = endpoints[relation.type];
                const edge = element('div', undefined, 'flow-v2-edge');
                edge.append(element('span', names.get(relation.from) || pair[0]),
                    element('span', `→ ${relationLabels[relation.type]} →`), element('span', names.get(relation.to) || pair[1]));
                row.append(edge, element('p', relation.label));
                diagram.append(row);
            }
            reviewBody.append(section('因果関係図', diagram));
        }
        const other = relations.filter(relation => !causal.includes(relation));
        if (other.length) {
            const list = element('ul');
            for (const relation of other) {
                list.append(element('li', `${relationLabels[relation.type]} · ${relation.label}`));
            }
            reviewBody.append(section('歴史知識のつながり', list));
        }
        const related = [...new Set([...(passage.history_question_ids || []), ...grade.results.flatMap(result => result.history_question_ids || [])])];
        if (related.length) reviewBody.append(linkedQuestions(related));

        finishReview(!exerciseState.legacy);
    }

    function alternativePattern() {
        const { entry } = run.plan[run.index];
        const current = exerciseState.exercise?.pattern.id;
        return current && eligiblePatterns(entry, run.filters).find(pattern => pattern.id !== current);
    }

    function finishReview(hasPatterns) {
        node('Workspace').hidden = true;
        node('Ordering').hidden = true;
        node('Contemporary').hidden = true;
        node('Alternate').hidden = !hasPatterns;
        node('Alternate').disabled = !alternativePattern();
        node('AlternateNote').hidden = !hasPatterns || !node('Alternate').disabled;
        node('Next').textContent = run.index + 1 === run.plan.length ? '演習結果を見る' : '次の問題へ';
        node('Review').hidden = false;
        focus(node('ReviewTitle'));
    }

    function repeatCurrent(alternate) {
        const item = run.plan[run.index];
        const current = exerciseState.exercise?.pattern.id;
        const other = alternate ? alternativePattern() : null;
        if (alternate && !other) return;
        run.plan.splice(run.index + 1, 0, { ...item, patternId: other?.id ?? current,
            seed: item.seed + ':' + Math.random(), mode: 'retry' });
        next();
    }

    function submit() {
        const state = exerciseState;
        if (!state || state.grade || state.composing) return;
        const grade = state.legacy ? gradeLegacyCloze(state) : root.HistoryFlowV2.grade(state.exercise, state.answers);
        if (!grade) return;
        state.grade = grade;
        root.StudyProgress?.grade(grade.perfect, grade.total, grade.correct);
        const { entry } = run.plan[run.index];
        attempts.set(studyKey(entry), { perfect: grade.perfect, missedBlankIds: grade.results.filter(result => !result.correct).map(result => result.id) });
        run.completed.push({ entry, perfect: grade.perfect, correct: grade.correct, total: grade.total, correction: grade.results.filter(result => !result.correct).map(result => result.answer).join(' ／ '), formats: grade.results.map((result, index) => {
            const blank = state.exercise.blanks[index];
            return { type: blank.format === 'choice' && isCausalAttribute(state.attributes.get(blank.id) ?? '') ? 'causal' : blank.format, correct: result.correct };
        }) });
        renderGrade(grade);
        if (state.legacy) return;
        if (demo && state.ticket) {
            const payload = root.HistoryFlowV2History.attempt(state.exercise, grade, { ...state.ticket, mode: run.plan[run.index].mode ?? run.mode });
            void demo.save(state.ticket, payload);
        } else if (demoIdentity) {
            node('StudySave').textContent = 'この試行は履歴に保存されていません。学習状況で同期を確認してください。';
        }
    }

    function showHistory(items, index) {
        const report = node('DemoReport');
        const analysis = root.HistoryFlowV2History.summarize(items, catalog.entries);
        const titles = new Map(catalog.entries.map(entry => [entry.id, entry.title]));
        const units = new Map(catalog.units.map(unit => [unit.id, unit.title]));
        const names = { choice: '個別選択', bank: '共通語群', text: '記述式' };
        const difficulty = { basic: '基礎', standard: '標準', advanced: '発展' };
        const percent = row => row.total ? Math.round(row.correct * 100 / row.total) + '%' : '—';
        savedAttempts = new Map([...analysis.latest].map(([id, attempt]) => [id, {
            perfect: attempt.perfect, missedBlankIds: attempt.slots.filter(slot => !slot.correct).map(slot => slot.blankId)
        }]));
        historyLoaded = true;
        const blanks = [...analysis.formats.values()].reduce((sum, row) =>
            ({ correct: sum.correct + row.correct, total: sum.total + row.total }), { correct: 0, total: 0 });
        const stats = element('dl', undefined, 'flow-v2-stats');
        for (const [label, value] of [['長文演習数', `${analysis.perfect.total}試行`],
            ['空欄正答率', `${percent(blanks)}（${blanks.correct}/${blanks.total}）`],
            ['完全正答率', `${percent(analysis.perfect)}（完全正答 ${analysis.perfect.correct}/${analysis.perfect.total}）`],
            ['取得範囲に現行版の記録なし', `${analysis.untouched.length}題`]]) {
            const card = element('div');
            card.append(element('dt', label), element('dd', value));
            stats.append(card);
        }
        const week = Date.now() - 7 * 86400 * 1000;
        const recent = items.filter(item => item.at >= week).length;
        report.replaceChildren(stats, element('p', `直近90日・最大90試行の取得範囲 · 旧版 ${analysis.archived}試行 · 取得した直近7日 ${recent}試行`));
        if (analysis.perfect.total < 3) {
            report.append(element('p', '試行が少ないため、単元や属性の得意・苦手を判定するにはデータ不足です。'));
        }
        if (currentPage === pageGeneration && !node('Settings').hidden) refreshSettings();
        const selection = ['choice', 'bank'].map(key => analysis.formats.get(key)).filter(Boolean)
            .reduce((sum, row) => ({ correct: sum.correct + row.correct, total: sum.total + row.total }), { correct: 0, total: 0 });
        const written = analysis.formats.get('text') || { correct: 0, total: 0 };
        const difference = selection.total >= 3 && written.total >= 3
            ? ` ／ 記述式 − 選択式 ${Math.round(100 * (written.correct / written.total - selection.correct / selection.total))}ポイント`
            : ' ／ 比較のためのデータ不足';
        report.append(element('p', `選択式 ${percent(selection)}（${selection.total}件） ／ 記述式 ${percent(written)}（${written.total}件）${difference}`));
        const byAttribute = new Map();
        for (const score of analysis.attributes.values()) {
            const [category, detail] = score.id.split('/');
            const label = category === 'relation'
                ? ({ result: '結果', influence: '影響', effect: '影響', impact: '影響', comparison: '地域間・事例比較',
                    means: '手段' }[detail] || relationLabels[detail] || 'その他の関係')
                : ({ time: '年代', date: '年代', geography: '地理' }[category] || '人物・用語');
            const total = byAttribute.get(label) || { id: label, correct: 0, total: 0, last: 0 };
            total.correct += score.correct;
            total.total += score.total;
            total.last = Math.max(total.last, score.last);
            byAttribute.set(label, total);
        }
        const groups = [
            ['単元', analysis.units, id => units.get(id), catalog.units.map(unit => unit.id)],
            ['出題内容・属性', byAttribute], ['解答形式', analysis.formats, id => names[id]],
            ['原文', analysis.passages, id => titles.get(id)],
            ['地域', analysis.regions, id => catalog.regions.get(id)?.label || (id === 'global' ? '地域横断' : id)],
            ['時代', analysis.periods, id => root.HistoryClassification.PERIOD_LABELS[id]],
            ['空欄', analysis.blanks, id => id.replace(/^[^/]+/, key => titles.get(key) || key)],
            ['知識', analysis.knowledge], ['空欄の難易度', analysis.difficulty, id => difficulty[id]],
            ['最初の観測と再挑戦', analysis.attemptKinds, id => id === 'retry' ? '同じ原文・版への再挑戦' : '取得範囲で最初の試行'],
            ['ヒント使用別', analysis.hints, id => id === 'used' ? '使用あり' : '使用なし']
        ];
        for (const [label, rows, name = id => id, ids = rows.keys()] of groups) {
            const group = element('details');
            const list = element('ul');
            for (const id of ids) {
                const score = rows.get(id);
                if (!score) {
                    list.append(element('li', `${name(id) || id} · 取得範囲に記録なし`));
                    continue;
                }
                const last = new Date(score.last).toLocaleString('ja-JP', { dateStyle: 'short', timeStyle: 'short' });
                const perfect = score.attempts ? ` ／ 完全正答 ${score.perfect}/${score.attempts}` : '';
                const accuracy = root.HistoryFlowV2History.assess(score);
                const flag = { insufficient: ' · 判定データ不足', weak: ' · 復習候補', observed: '' }[accuracy.state];
                const correct = Number(score.correct.toFixed(2));
                list.append(element('li', `${name(id) || id} · ${percent(score)}（${correct}/${score.total}観測） · 最終 ${last}${perfect}${flag}`));
            }
            if (!list.childElementCount) continue;
            group.append(element('summary', label), list);
            report.append(group);
        }
        const untouched = element('details');
        const unread = element('ul');
        for (const item of analysis.untouched) {
            unread.append(element('li', item.title));
        }
        untouched.append(element('summary', `取得範囲に現行版の記録なし ${analysis.untouched.length}題`), unread);
        report.append(untouched);
        report.append(element('p', `最新試行に誤答あり ${analysis.status.incorrect.length}題 · 誤答後に完全正答 ${analysis.status.reviewed.length}題`));
        const allowed = new Map(catalog.entries.map(entry => [entry.id, entry.revision]));
        recommended = root.HistoryFlowV2History.recommendation(analysis, index
            .filter(entry => allowed.get(entry.id) === entry.revision));
        node('DemoReview').hidden = !recommended;
        if (recommended) node('DemoReview').textContent = `優先復習 · ${titles.get(recommended.passageId)}`;
    }

    function configureHistory() {
        const sessionNote = node('SessionNote').textContent;
        if (demo.production) {
            node('DemoTitle').textContent = '長文履歴・弱点分析';
            node('DemoNote').textContent = '現在のアカウントに長文の採点結果を保存します。記述の答案本文は保存しません。';
            node('DemoReset').textContent = '長文履歴を消去';
            node('DemoLogout').hidden = true;
        }
        demo.observe(info => {
            const visible = !demo.production || Boolean(info.uid);
            node('Demo').hidden = !visible;
            node('HistoryUnavailable').hidden = visible;
            node('DemoStatus').hidden = !visible;
            node('SessionNote').textContent = demo.production ? (info.ready ? '長文の採点結果を現在のアカウントに保存します。' : sessionNote) :
                'デモにログインすると、長文の採点結果をデモ環境に保存します。';
            const identity = demo.production ? info.uid : info.email;
            const accountChanged = Boolean(demoIdentity || identity) && demoIdentity !== identity;
            if (accountChanged || info.resetting) {
                demoRequest += 1;
                recommended = undefined;
                historyLoaded = false;
                savedAttempts.clear();
                attempts.clear();
                lastPattern.clear();
                if (accountChanged && (!demo.production || demoIdentity) && catalog && currentPage === pageGeneration && node('Settings').hidden) {
                    clearStudyView();
                    view('Settings');
                }
                if (catalog && !node('Settings').hidden) refreshSettings();
                node('DemoReport').replaceChildren();
                node('DemoReview').hidden = true;
            }
            demoIdentity = identity;
            node('DemoLogin').hidden = demo.production || Boolean(identity);
            node('DemoAccount').hidden = !identity;
            node('DemoLoad').disabled = !info.ready;
            node('DemoRetry').disabled = !identity;
            node('DemoReset').disabled = !info.ready && !info.resetting;
            node('DemoIdentity').textContent = demo.production ? '' : info.email || '';
            const pending = info.pending ? `未同期 ${info.pending}件 · 空欄 ${info.pendingResults.correct}/${info.pendingResults.total}正解` : '';
            node('DemoStatus').textContent = [info.message, pending].filter(Boolean).join(' ');
            if (node('StudySave') && visible) node('StudySave').textContent = node('DemoStatus').textContent;
        });
        node('DemoLogin').addEventListener('submit', async event => {
            event.preventDefault();
            try {
                await demo.login(node('DemoEmail').value.trim(), node('DemoPassword').value,
                    event.submitter === node('DemoRegister'));
            } catch (_) {
                node('DemoStatus').textContent = demo.ownerOnly ? '所有者のテスト用パスフレーズと接続を確認してください。'
                    : 'デモに接続できませんでした。@example.test のテスト用メールとパスワードを確認してください。';
            } finally {
                node('DemoPassword').value = '';
            }
        });
        node('DemoLogout').addEventListener('click', async () => {
            try { await demo.logout(); }
            catch (_) { node('DemoStatus').textContent = 'ログアウトを確認できませんでした。再試行してください。'; }
        });
        node('DemoRetry').addEventListener('click', () => void demo.retry());
        node('DemoLoad').addEventListener('click', async () => {
            const request = ++demoRequest;
            try {
                const [items, listed] = await Promise.all([demo.load(), catalogSource.load()]);
                if (request !== demoRequest) return;
                catalog ??= listed;
                const index = demo.production ? await catalogSource.loadReviewIndex().catch(() => []) : root.HISTORY_FLOW_DEMO_INDEX || [];
                if (request === demoRequest && catalog) showHistory(items, index);
            } catch (_) {
                if (request === demoRequest) node('DemoStatus').textContent = '履歴を取得できませんでした。再試行してください。';
            }
        });
        node('DemoReset').addEventListener('click', async () => {
            if (!root.confirm(demo.production ? 'このアカウントの長文履歴をすべて消去しますか？' : 'デモの長文履歴をすべて消去しますか？')) return;
            try { await demo.reset(); }
            catch (_) { node('DemoStatus').textContent = '消去を完了できませんでした。再開できます。'; }
        });
        node('DemoReview').addEventListener('click', () => {
            const entry = catalog?.entries.find(item => item.id === recommended?.passageId);
            if (!entry) return;
            root.showPage('flowV2Page');
            currentPage = pageGeneration;
            beginRun([entry], { ...defaultSettings, count: '1', formats: longFormats }, { mode: 'long_review', patternId: recommended.patternId });
        });
    }
    root.openLongHistory = () => demo?.open?.();
    if (demo) configureHistory();
    root.addEventListener('history-flow-production-ready', () => {
        if (demo) return;
        demo = root.HistoryFlowV2Production;
        configureHistory();
        if (currentPage === pageGeneration || document.getElementById('progressPage').style.display === '') demo.open();
    });

    function next() {
        if (!exerciseState?.grade) return;
        exerciseState = undefined;
        run.index += 1;
        if (run.index < run.plan.length) {
            loadExercise();
            return;
        }
        const perfect = run.completed.filter(result => result.perfect).length;
        root.StudyProgress?.finish();
        const cloze = run.completed.filter(result => result.formats);
        const slots = cloze.reduce((sum, result) => sum + result.total, 0);
        const correct = cloze.reduce((sum, result) => sum + result.correct, 0);
        const byType = new Map();
        for (const result of run.completed) {
            for (const { type, correct } of result.formats ?? [{ type: result.entry.type, correct: result.perfect }]) {
                const count = byType.get(type) ?? { correct: 0, total: 0 };
                count.total += 1;
                count.correct += Number(correct);
                byType.set(type, count);
            }
        }
        const labels = { ...formatLabels, contemporary: 'F 同時代判定' };
        const breakdown = [
            ...(slots ? [`空欄正答率 ${Math.round(100 * correct / slots)}%（${correct}/${slots}）`,
                `穴埋めの完答率 ${Math.round(100 * cloze.filter(result => result.perfect).length / cloze.length)}%`] : []),
            ...[...byType].map(([type, score]) => `${labels[type]} ${Math.round(100 * score.correct / score.total)}%（${score.correct}/${score.total}）`)
        ];
        const mistakes = run.completed.filter(result => !result.perfect).map(({ entry, correction }) =>
            ({ prompt: entry.title ?? entry.question.replace(/\{[^{}]+\}/g, '［空欄］'), answer: correction }));
        node('SummaryText').textContent = '';
        root.StudyUI.result(node('ResultSummary'), { correct: perfect, total: run.completed.length, mistakes, breakdown, unit: '題' });
        node('Mistakes').hidden = !mistakes.length;
        node('Mistakes').textContent = `間違えた${mistakes.length}題を復習する`;
        view('Summary');
        focus(node('SummaryTitle'));
    }

    const entryMenu = document.getElementById('headerMenu');
    document.addEventListener('click', event => {
        if (entryMenu.open && !entryMenu.contains(event.target)) entryMenu.open = false;
    });
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape' && !event.defaultPrevented && entryMenu.open) {
            entryMenu.open = false;
            focus(document.getElementById('headerMenuToggle'));
        }
    });
    root.openUnifiedHistoryFlow = open;
    node('Back').addEventListener('click', () => root.showPage('sheetPage'));
    node('StudyExit').addEventListener('click', openSettings);
    const exitReading = () => reading?.delivery ? openChronicle() : openSettings();
    node('ReadingExit').addEventListener('click', exitReading);
    node('Change').addEventListener('click', exitReading);
    if (node('Chronicle')) {
        root.openStudyChronicle = openChronicle;
        root.clearStudyChronicle = () => {
            delivery = { rows: [], viewed: new Set() };
            node('ChronicleList').replaceChildren();
            node('ChronicleInput').value = '';
            node('ChronicleSheetUrl').value = '';
            node('ChronicleSheetStatus').textContent = '';
            node('ChronicleStatus').textContent = '';
            if (reading?.delivery) {
                clearStudyView();
                node('ReadingTitle').textContent = '';
                node('ReadRelated').replaceChildren();
                view('');
            }
        };
        node('OpenChronicle').addEventListener('click', openChronicle);
        node('ChronicleBack').addEventListener('click', () => root.showPage('sheetPage'));
        node('ChronicleSheetForm').addEventListener('submit', async event => {
            event.preventDefault();
            const account = captureAccountContext(), version = renderVersion;
            if (!account.uid || currentUser.isAnonymous) return;
            try {
                const source = chronicle.sheetSource(node('ChronicleSheetUrl').value);
                if ([SHEET_ID, root.HISTORY_QUESTIONS_CONFIG?.spreadsheetId, root.HISTORY_FLOW_CONFIG?.spreadsheetId].includes(source.id)) {
                    throw new Error('既存教材とは別の配信用ファイルを指定してください。');
                }
                const state = await studyWorkspace.account(account.uid, stored => {
                    stored.chronicleSheet = source;
                    return stored;
                });
                if (!isCurrent(version) || !isCurrentAccount(account)) return;
                showChronicleStore(state);
                await refreshChronicleSheet(account, version, true);
            } catch (error) {
                if (isCurrent(version) && isCurrentAccount(account)) node('ChronicleSheetStatus').textContent = error.message;
            }
        });
        node('ChronicleSheetRefresh').addEventListener('click', () => refreshChronicleSheet(captureAccountContext(), renderVersion, true));
        node('ChronicleSheetDisconnect').addEventListener('click', async () => {
            const account = captureAccountContext(), version = renderVersion;
            try {
                const state = await studyWorkspace.account(account.uid, stored => {
                    delete stored.chronicleSheet;
                    return stored;
                });
                if (isCurrent(version) && isCurrentAccount(account)) showChronicleStore(state);
            } catch (error) {
                if (isCurrent(version) && isCurrentAccount(account)) node('ChronicleSheetStatus').textContent = error.message;
            }
        });
        for (const [control, event] of [['ChronicleSearch', 'input'], ['ChronicleFilter', 'change'], ['ChronicleOrder', 'change']]) {
            node(control).addEventListener(event, drawChronicle);
        }
        node('ChronicleImport').addEventListener('submit', async event => {
            event.preventDefault();
            const account = captureAccountContext(), version = renderVersion;
            if (!account.uid || currentUser.isAnonymous) return;
            try {
                const incoming = chronicle.parse(node('ChronicleInput').value);
                const result = await studyWorkspace.account(account.uid, state => {
                    const result = chronicle.merge(state.chronicles ?? [], incoming);
                    state.chronicles = result.rows;
                    return result;
                });
                if (!isCurrent(version) || !isCurrentAccount(account)) return;
                delivery.rows = result.rows;
                node('ChronicleInput').value = '';
                node('ChronicleStatus').textContent = result.added ? `${result.added}件の教材を取り込みました。` : '登録済みの教材です。';
                drawChronicle();
            } catch (error) {
                if (isCurrent(version) && isCurrentAccount(account)) node('ChronicleStatus').textContent = error.message;
            }
        });
    }
    node('RetryLoad').addEventListener('click', () => retryLoad?.());
    node('Settings').addEventListener('change', () => {
        try { root.localStorage.setItem(settingsKey, JSON.stringify(settings())); }
        catch (_) { /* Continue with the in-memory settings on devices that block storage. */ }
        refreshSettings();
    });
    for (const group of node('Settings').querySelectorAll('[data-flow-segments]')) {
        const control = node('Settings').querySelector(`select[name="${group.dataset.flowSegments}"]`);
        group.replaceChildren(...[...control.options].map(option => {
            const item = button(option.textContent, '', () => {
                control.value = item.value;
                control.dispatchEvent(new Event('change', { bubbles: true }));
            });
            item.value = option.value;
            return item;
        }));
    }
    node('ToggleFormats').addEventListener('click', () => {
        const inputs = [...node('Formats').querySelectorAll('input')];
        const checked = inputs.some(input => !input.checked);
        for (const input of inputs) input.checked = checked;
        inputs[0].dispatchEvent(new Event('change', { bubbles: true }));
    });
    for (const [name, direction] of [['BlankPrev', -1], ['BlankNext', 1]]) {
        node(name).addEventListener('click', () => selectBlank(exerciseState.exercise.blanks[exerciseState.active.ordinal - 1 + direction]));
    }
    node('ReadPrev').addEventListener('click', () => { reading.index -= 1; readCurrent(); });
    node('ReadNext').addEventListener('click', () => { reading.index += 1; readCurrent(); });
    node('ReadPractice').addEventListener('click', () => {
        const entry = reading.entries[reading.index];
        const filters = { ...reading.filters, mode: 'normal', quantity: 'items', count: '1' };
        if (!eligiblePatterns(entry, filters).length) Object.assign(filters,
            { formats: longFormats, content: '', difficulty: '' });
        beginRun([entry], filters);
    });
    node('Start').addEventListener('click', () => {
        const filters = settings();
        if (filters.mode === 'read') beginReading();
        else beginRun(candidates(filters), filters);
    });
    node('OrderingRetry').addEventListener('click', () => {
        legacy.failed = false;
        refreshSettings();
    });
    node('Input').addEventListener('compositionstart', () => {
        exerciseState.composing = true;
        refreshAnswers();
    });
    node('Input').addEventListener('compositionend', event => {
        if (!exerciseState || exerciseState.grade || !exerciseState.composing) return;
        exerciseState.composing = false;
        saveAnswer(event.target.value);
    });
    node('Input').addEventListener('input', event => {
        if (!event.isComposing && !exerciseState.composing) saveAnswer(event.target.value);
    });
    function confirmInput() {
        if (exerciseState.composing) return;
        saveAnswer(node('Input').value, true);
    }
    node('InputConfirm').addEventListener('click', confirmInput);
    node('Input').addEventListener('keydown', event => {
        if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229 || exerciseState.composing) return;
        event.preventDefault();
        confirmInput();
    });
    node('Clear').addEventListener('click', () => {
        node('Input').value = '';
        if (exerciseState.active.format === 'text') focus(node('Input'));
        else focus(node('EditorTitle'));
        saveAnswer('');
    });
    node('Locate').addEventListener('click', () => focus(exerciseState.blanks.get(exerciseState.active.id)));
    node('Submit').addEventListener('click', submit);
    node('FindUnanswered').addEventListener('click', () => findUnanswered());
    node('OrderReset').addEventListener('click', () => {
        exerciseState.ordered = [...exerciseState.initial];
        renderOrdering();
        node('OrderFeedback').textContent = '最初の並びに戻しました。';
    });
    node('OrderSubmit').addEventListener('click', gradeOrdering);
    node('Next').addEventListener('click', next);
    node('FNext').addEventListener('click', next);
    node('Replay').addEventListener('click', () => repeatCurrent(false));
    node('Alternate').addEventListener('click', () => repeatCurrent(true));
    const uniqueEntries = entries => [...new Map(entries.map(entry => [studyKey(entry), entry])).values()];
    node('Retry').addEventListener('click', () => run.mode === 'long_review' ? beginRun(uniqueEntries(run.plan.map(item => item.entry)), run.filters, { mode: 'long_review' }) : beginRun(candidates(run.filters), run.filters));
    node('Mistakes').addEventListener('click', () => beginRun(
        uniqueEntries(run.completed.filter(result => !result.perfect).map(({ entry }) => entry)), run.filters, { review: true }));
})(window);
