(function (root) {
    'use strict';

    const node = name => document.getElementById('flowV2' + name);
    const settingsKey = 'history-flow-v2-settings';
    const defaultSettings = { unit: '', mode: 'normal', count: '3', area: '', period: '', century: '',
        theme: '', axis: '', difficulty: '', length: '', format: 'cloze', order: 'random', content: '', autoAdvance: true };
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
    const ordering = { entries: null, pending: null, failed: false };
    const studyKey = entry => entry.type === 'ordering' ? 'ordering:' + entry.id : entry.id;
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
        renderVersion += 1;
        for (const stage of ['Settings', 'Reading', 'Work', 'Summary']) node(stage).hidden = stage !== name;
        node('Change').hidden = !catalog || name === 'Settings';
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

    function settings() {
        return Object.fromEntries(fields().map(control => [control.name, control.type === 'checkbox' ? control.checked : control.value]));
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
        return new Set(catalog.entries.flatMap(entry => entry[field].split(';').filter(Boolean)));
    }

    function prepareSettings() {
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

        let saved;
        try { saved = JSON.parse(root.localStorage.getItem(settingsKey)); }
        catch (_) { saved = null; }
        for (const control of fields()) {
            const value = control.name === 'count' && saved?.count === '20' ? '10' : saved?.[control.name];
            if (control.type === 'checkbox') control.checked = typeof value === 'boolean' ? value : defaultSettings[control.name];
            else control.value = [...control.options].some(option => option.value === value) ? value : defaultSettings[control.name];
        }
    }

    function eligiblePatterns(entry, filters) {
        return entry.patterns.filter(pattern => {
            if (filters.difficulty && filters.difficulty !== pattern.difficulty) return false;
            if (filters.content && !(pattern.content & contentFlags[filters.content])) return false;
            const sentence = Boolean(pattern.content & contentFlags.sentenceChoice);
            if (filters.format === 'causal') return sentence;
            if (filters.format === 'choice') return pattern.format === 'choice' && !sentence;
            return !filters.format || filters.format === 'cloze' || pattern.format === filters.format;
        });
    }

    function usesOrdering(filters) {
        return filters.mode !== 'read' && (!filters.format || filters.format === 'ordering') &&
            !['unit', 'theme', 'axis', 'length', 'difficulty', 'content'].some(field => filters[field]);
    }

    function requestOrdering() {
        if (ordering.entries || ordering.pending || ordering.failed) return;
        ordering.pending = root.HistoryFlowSource.load(catalog.regions, undefined, (url, options) =>
            root.fetch(url, { ...options, signal: AbortSignal.timeout(5000) })).then(({ questions, errors }) => {
            if (errors.length) throw new Error('Invalid published ordering data');
            ordering.entries = questions.filter(question => question.type === 'ordering');
        }).catch(() => { ordering.failed = true; }).finally(() => {
            ordering.pending = null;
            if (!node('Settings').hidden && currentPage === pageGeneration && catalog) refreshSettings();
        });
    }

    function candidates(filters, includeStudyState = true) {
        const classificationFilters = {
            areas: filters.area && filters.area !== 'global' ? [filters.area] : [],
            periods: filters.period ? [filters.period] : [], centuries: filters.century ? [filters.century] : []
        };
        const useClassification = classificationFilters.areas.length || classificationFilters.periods.length || classificationFilters.centuries.length;
        const matches = entry => {
            if (filters.area === 'global' && entry.area_codes !== 'global') return false;
            if (includeStudyState && (filters.mode === 'weak' || filters.mode === 'untouched')) {
                const last = lastAttempt(entry);
                if (filters.mode === 'untouched' ? last : !last || last.perfect) return false;
            }
            return !useClassification || root.HistoryClassification.matches(entry, classificationFilters, catalog.regions);
        };
        const long = filters.format === 'ordering' ? [] : catalog.entries.filter(entry =>
            (!filters.unit || filters.unit === entry.unit_id) && (!filters.theme || entry.themes.includes(filters.theme)) &&
            (!filters.axis || filters.axis === entry.axis) && (!filters.length || filters.length === entry.length) &&
            eligiblePatterns(entry, filters).length && matches(entry));
        return usesOrdering(filters) ? [...long, ...(ordering.entries ?? []).filter(matches)] : long;
    }

    function answerRange(entries, filters) {
        const count = Math.min(Number(filters.count), entries.length);
        const chosen = filters.order === 'chronological' ? chronological(entries).slice(0, count) : entries;
        const sizes = chosen.map(entry => entry.type === 'ordering' ? [1] : eligiblePatterns(entry, filters).map(pattern => pattern.blank_count));
        const total = (values, compare) => values.sort(compare).slice(0, count).reduce((sum, value) => sum + value, 0);
        return [total(sizes.map(values => Math.min(...values)), (a, b) => a - b),
            total(sizes.map(values => Math.max(...values)), (a, b) => b - a)];
    }

    function refreshSettings() {
        const values = settings();
        const readingMode = values.mode === 'read';
        const withOrdering = usesOrdering(values);
        if (withOrdering) requestOrdering();
        const available = candidates(values);
        const patternCount = available.reduce((count, entry) => count +
            (entry.type === 'ordering' ? 1 : eligiblePatterns(entry, values).length), 0);
        const [minimum, maximum] = answerRange(available, values);
        const count = Math.min(available.length, Number(values.count));
        const message = available.length
            ? `教材 ${available.length}題 · パターン ${patternCount}件 · ${readingMode ? `読む文章 ${count}題` :
                `想定解答 ${minimum === maximum ? minimum : `${minimum}〜${maximum}`}件（${count}題）`}`
            : '条件に合う教材がありません。学習モードや設定を変更してください。';
        const orderingNote = withOrdering && ordering.pending ? '並べ替え教材を確認中です。'
            : withOrdering && ordering.failed ? '並べ替え教材を取得できませんでした。'
            : values.format === 'ordering' && readingMode ? '通史を読むには穴埋め形式を選んでください。'
            : values.format === 'ordering' && !withOrdering ? '並べ替えを出題するには単元・難易度・詳細分類を「すべて」にしてください。' : '';
        node('Availability').textContent = [message, orderingNote].filter(Boolean).join(' ');
        node('Status').textContent = '';
        node('OrderingRetry').hidden = !withOrdering || !ordering.failed;
        node('Start').disabled = !available.length || (withOrdering && Boolean(ordering.pending));
        node('Start').textContent = readingMode ? '通史を読む' : '演習を始める';
        const scope = node('StudyScope');
        scope.hidden = values.mode !== 'weak' && values.mode !== 'untouched';
        scope.textContent = historyLoaded ? '長文は直近90日・最大90試行の取得分と今回の解答を使います。並べ替えはセッション内の解答を使います。'
            : '苦手復習と未演習の判定には、このセッション内の解答を使います。';
    }

    function resetEditor() {
        editor.hidden = true;
    }

    function clearStudyView() {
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

    function chronological(entries) {
        const unitOrder = new Map(catalog.units.map(unit => [unit.id, unit.order]));
        const firstYear = entry => Math.min(...root.HistoryClassification.parseRanges(entry.time_ranges).map(([year]) => year));
        const dated = entries.map(entry => ({ entry, year: firstYear(entry) }));
        return dated.sort((a, b) => a.year - b.year || (unitOrder.get(a.entry.unit_id) ?? 1000) - (unitOrder.get(b.entry.unit_id) ?? 1000))
            .map(item => item.entry);
    }

    function shuffle(entries) {
        const result = [...entries];
        for (let index = result.length - 1; index > 0; index -= 1) {
            const next = Math.floor(Math.random() * (index + 1));
            [result[index], result[next]] = [result[next], result[index]];
        }
        return result;
    }

    function paragraphs(target, prose) {
        target.replaceChildren(...prose.split(/\n[ \t]*\n(?:[ \t]*\n)*/).map(part => element('p', part)));
    }

    async function readCurrent() {
        const version = view('', '長文を読み込んでいます…');
        const entry = reading.entries[reading.index];
        try {
            const passage = await root.HistoryFlowV2Catalog.loadPassage(entry);
            if (!isCurrent(version)) return;
            node('ReadingTitle').textContent = passage.title;
            paragraphs(node('ReadingText'), root.HistoryFlowV2.completed(passage));
            node('ReadPrev').disabled = reading.index === 0;
            node('ReadNext').disabled = reading.index === reading.entries.length - 1;
            view('Reading', `通史学習 ${reading.index + 1} / ${reading.entries.length} 題`);
            focus(node('ReadingTitle'));
        } catch (_) {
            if (isCurrent(version)) loadFailed('長文を読み込めませんでした。接続を確認してください。', readCurrent);
        }
    }

    function beginReading() {
        const filters = settings();
        const available = candidates({ ...filters, mode: 'read' }, false);
        const entries = (filters.order === 'chronological' ? chronological(available) : shuffle(available))
            .slice(0, Number(filters.count));
        if (!entries.length) return;
        reading = { entries, index: 0, filters };
        readCurrent();
    }

    function beginRun(entries, filters, { review = false, patternId, mode = review ? 'retry' : filters.mode } = {}) {
        const ordered = filters.order === 'chronological' ? chronological(entries) : shuffle(entries);
        if (filters.order === 'random' && ordered.length > 1 && studyKey(ordered[0]) === lastPassageId) {
            [ordered[0], ordered[1]] = [ordered[1], ordered[0]];
        }
        const seed = Math.random();
        const plan = ordered.slice(0, Number(filters.count)).map(entry => ({
            entry,
            patternId,
            seed: `${seed}:${entry.id}:${entry.revision}`,
            previousId: lastPattern.get(entry.id),
            preferredBlankIds: review || filters.mode === 'weak'
                ? lastAttempt(entry)?.missedBlankIds || [] : []
        }));
        if (!plan.length) return;
        reading = undefined;
        run = { plan, filters, mode, index: 0, completed: [] };
        loadExercise();
    }

    async function loadExercise() {
        const { entry, seed, previousId, preferredBlankIds, patternId } = run.plan[run.index];
        if (entry.type === 'ordering') {
            startOrdering(entry, seed);
            return;
        }
        const version = view('', '演習の長文を読み込んでいます…');
        try {
            const engine = root.HistoryFlowV2;
            const passage = await root.HistoryFlowV2Catalog.loadPassage(entry);
            if (!isCurrent(version)) return;
            const allowed = new Set(eligiblePatterns(entry, run.filters).map(item => item.id));
            const pool = passage.patterns.filter(item => allowed.has(item.id));
            const pattern = patternId ? passage.patterns.find(item => item.id === patternId && item.reviewed) :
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
        node('Position').textContent = `文章 ${run.index + 1} / ${run.plan.length}`;
        node('WorkTitle').textContent = title;
        node('Review').hidden = true;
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
        const sentence = blank.format === 'choice' && isCausalAttribute(state.attributes.get(blank.id));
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
        focus(node('WorkTitle'));
    }

    function renderOrdering() {
        const { ordered } = exerciseState;
        const rows = ordered.map((event, index) => {
            const row = element('li');
            row.append(element('p', event.text));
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
        attempts.set(studyKey(entry), { perfect });
        run.completed.push({ entry, perfect, correct: Number(perfect), total: 1, ordering: true });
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
            item.append(element('p', result.explanation));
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
            section('長文全体の解説', element('p', passage.explanation)));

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

        finishReview(true);
    }

    function alternativePattern() {
        const { entry } = run.plan[run.index];
        const current = exerciseState.exercise?.pattern.id;
        return current && eligiblePatterns(entry, run.filters).find(pattern => pattern.id !== current);
    }

    function finishReview(hasPatterns) {
        node('Workspace').hidden = true;
        node('Ordering').hidden = true;
        node('Alternate').hidden = !hasPatterns;
        node('Alternate').disabled = !alternativePattern();
        node('AlternateNote').hidden = !hasPatterns || !node('Alternate').disabled;
        node('Next').textContent = run.index + 1 === run.plan.length ? '演習結果を見る' : '次の文章へ';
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
        const grade = root.HistoryFlowV2.grade(state.exercise, state.answers);
        if (!grade) return;
        state.grade = grade;
        const { entry } = run.plan[run.index];
        attempts.set(studyKey(entry), { perfect: grade.perfect, missedBlankIds: grade.results.filter(result => !result.correct).map(result => result.id) });
        run.completed.push({ entry, perfect: grade.perfect, correct: grade.correct, total: grade.total });
        renderGrade(grade);
        if (demo && state.ticket) {
            const payload = root.HistoryFlowV2History.attempt(state.exercise, grade, { ...state.ticket, mode: run.plan[run.index].mode ?? run.mode });
            void demo.save(state.ticket, payload);
        } else if (demoIdentity) {
            node('DemoStatus').textContent = 'この試行は履歴に保存されていません。次の演習を始める前に同期を確認してください。';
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
        refreshSettings();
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
                if (accountChanged && (!demo.production || demoIdentity) && catalog && node('Settings').hidden) {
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
                const items = await demo.load();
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
            if (entry) beginRun([entry], { ...defaultSettings, count: '1' }, { mode: 'long_review', patternId: recommended.patternId });
        });
    }
    if (demo) configureHistory();
    root.addEventListener('history-flow-production-ready', () => {
        if (demo) return;
        demo = root.HistoryFlowV2Production;
        configureHistory();
        if (currentPage === pageGeneration) demo.open();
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
        const orderings = run.completed.filter(result => result.ordering);
        const long = run.completed.filter(result => !result.ordering);
        const slots = long.reduce((sum, result) => sum + result.total, 0);
        const correct = long.reduce((sum, result) => sum + result.correct, 0);
        node('SummaryText').textContent = [
            long.length ? `長文 ${long.length}題 ／ 空欄 ${correct} / ${slots} 正解` : '',
            orderings.length ? `並べ替え ${orderings.filter(result => result.perfect).length} / ${orderings.length} 正解` : '',
            `完全正答 ${perfect}題`
        ].filter(Boolean).join(' ／ ');
        node('Mistakes').hidden = perfect === run.completed.length;
        view('Summary');
        focus(node('SummaryTitle'));
    }

    const entryMenu = document.getElementById('headerMenu');
    node('Open').addEventListener('click', () => {
        entryMenu.open = false;
        open();
    });
    document.addEventListener('click', event => {
        if (entryMenu.open && !entryMenu.contains(event.target)) entryMenu.open = false;
    });
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape' && !event.defaultPrevented && entryMenu.open) {
            entryMenu.open = false;
            focus(document.getElementById('headerMenuToggle'));
        }
    });
    node('Back').addEventListener('click', () => root.openHistoryFlow());
    node('Change').addEventListener('click', openSettings);
    node('RetryLoad').addEventListener('click', () => retryLoad?.());
    node('Settings').addEventListener('change', () => {
        try { root.localStorage.setItem(settingsKey, JSON.stringify(settings())); }
        catch (_) { /* Continue with the in-memory settings on devices that block storage. */ }
        refreshSettings();
    });
    node('ReadPrev').addEventListener('click', () => { reading.index -= 1; readCurrent(); });
    node('ReadNext').addEventListener('click', () => { reading.index += 1; readCurrent(); });
    node('ReadPractice').addEventListener('click', () => beginRun([reading.entries[reading.index]], { ...reading.filters, mode: 'normal' }));
    node('Start').addEventListener('click', () => {
        const filters = settings();
        if (filters.mode === 'read') beginReading();
        else beginRun(candidates(filters), filters);
    });
    node('OrderingRetry').addEventListener('click', () => {
        ordering.failed = false;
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
    node('Replay').addEventListener('click', () => repeatCurrent(false));
    node('Alternate').addEventListener('click', () => repeatCurrent(true));
    const uniqueEntries = entries => [...new Map(entries.map(entry => [studyKey(entry), entry])).values()];
    node('Retry').addEventListener('click', () => beginRun(uniqueEntries(run.plan.map(item => item.entry)), run.filters, { mode: 'retry' }));
    node('Mistakes').addEventListener('click', () => beginRun(
        uniqueEntries(run.completed.filter(result => !result.perfect).map(({ entry }) => entry)), run.filters, { review: true }));
})(window);
