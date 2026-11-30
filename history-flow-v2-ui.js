(function (root) {
    'use strict';

    const node = name => document.getElementById('flowV2' + name);
    const settingsKey = 'history-flow-v2-settings';
    const defaultSettings = { unit: '', mode: 'normal', count: '3', area: '', period: '', century: '',
        theme: '', axis: '', difficulty: '', length: '', format: '', order: 'random' };
    const themeLabels = { politics: '政治', economics: '経済', society: '社会', religion: '宗教',
        culture: '文化', diplomacy: '外交', trade: '交易', technology: '技術', taxation: '税制',
        institutions: '制度', ideas: '思想', revolution: '革命', war: '戦争' };
    const relationLabels = { chronology: '時系列', cause: '原因', background: '背景', purpose: '目的', result: '結果・影響',
        person_policy: '人物と政策', membership: '所属', contemporary: '同時代', comparison: '比較',
        continuity: '継承・変容', geography: '地理的関係' };

    let catalog, currentPage, renderVersion = 0, reading, run, exerciseState, retryLoad, lastPassageId;
    const attempts = new Map();
    const lastPattern = new Map();
    const editor = node('Editor');
    const demo = root.HistoryFlowDemo;
    let recommended, demoIdentity, demoRequest = 0;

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
        return [...node('Settings').querySelectorAll('select')];
    }

    function settings() {
        return Object.fromEntries(fields().map(control => [control.name, control.value]));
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
            const value = saved?.[control.name];
            control.value = [...control.options].some(option => option.value === value) ? value : defaultSettings[control.name];
        }
    }

    function eligiblePatterns(entry, filters) {
        return entry.patterns.filter(pattern => (!filters.format || filters.format === pattern.format) &&
            (!filters.difficulty || filters.difficulty === pattern.difficulty));
    }

    function candidates(filters, includeStudyState = true) {
        const classification = root.HistoryClassification;
        const classificationFilters = {
            areas: filters.area && filters.area !== 'global' ? [filters.area] : [],
            periods: filters.period ? [filters.period] : [], centuries: filters.century ? [filters.century] : []
        };
        const useClassification = classificationFilters.areas.length || classificationFilters.periods.length || classificationFilters.centuries.length;
        return catalog.entries.filter(entry => {
            if ((filters.unit && filters.unit !== entry.unit_id) || (filters.theme && !entry.themes.includes(filters.theme)) ||
                (filters.axis && filters.axis !== entry.axis) || (filters.length && filters.length !== entry.length) ||
                (filters.area === 'global' && entry.area_codes !== 'global') || !eligiblePatterns(entry, filters).length) return false;
            if (includeStudyState && filters.mode !== 'normal') {
                const last = attempts.get(entry.id);
                if (filters.mode === 'untouched' ? last : !last || last.perfect) return false;
            }
            return !useClassification || classification.matches(entry, classificationFilters, catalog.regions);
        });
    }

    function refreshSettings() {
        const values = settings();
        const available = candidates(values);
        node('Read').disabled = !available.length && (values.mode === 'normal' || !candidates(values, false).length);
        node('Start').disabled = !available.length;
        if (!available.length) {
            node('Status').textContent = '演習の条件に合う長文がありません。単元や詳細設定を変更してください。';
            return;
        }
        const counts = available.flatMap(entry => eligiblePatterns(entry, values).map(pattern => pattern.blank_count));
        const min = Math.min(...counts), max = Math.max(...counts);
        node('Status').textContent = `演習対象 ${available.length}題 ／ 1題につき ${min === max ? min : `${min}〜${max}`}空欄`;
    }

    function resetEditor() {
        editor.hidden = true;
        node('Passage').after(editor);
    }

    function clearStudyView() {
        reading = undefined;
        run = undefined;
        exerciseState = undefined;
        resetEditor();
        for (const name of ['ReadingText', 'Passage', 'Options', 'ReviewBody']) node(name).replaceChildren();
        node('Input').value = '';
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
        loadCatalog();
    }

    function chronological(entries) {
        const unitOrder = new Map(catalog.units.map(unit => [unit.id, unit.order]));
        const firstYear = entry => Math.min(...root.HistoryClassification.parseRanges(entry.time_ranges).map(([year]) => year));
        const dated = entries.map(entry => ({ entry, year: firstYear(entry) }));
        return dated.sort((a, b) => a.year - b.year || unitOrder.get(a.entry.unit_id) - unitOrder.get(b.entry.unit_id))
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
        const entries = chronological(candidates(filters, false));
        if (!entries.length) return;
        reading = { entries, index: 0, filters };
        readCurrent();
    }

    function beginRun(entries, filters, { review = false, patternId, mode = review ? 'retry' : filters.mode } = {}) {
        const ordered = filters.order === 'chronological' ? chronological(entries) : shuffle(entries);
        if (filters.order === 'random' && ordered.length > 1 && ordered[0].id === lastPassageId) {
            [ordered[0], ordered[1]] = [ordered[1], ordered[0]];
        }
        const seed = Math.random();
        const plan = ordered.slice(0, Number(filters.count)).map(entry => ({
            entry,
            patternId,
            seed: `${seed}:${entry.id}:${entry.revision}`,
            previousId: lastPattern.get(entry.id),
            preferredBlankIds: review || filters.mode === 'weak'
                ? attempts.get(entry.id)?.missedBlankIds || [] : []
        }));
        if (!plan.length) return;
        reading = undefined;
        run = { plan, filters, mode, index: 0, completed: [] };
        loadExercise();
    }

    async function loadExercise() {
        const { entry, seed, previousId, preferredBlankIds, patternId } = run.plan[run.index];
        const version = view('', '演習の長文を読み込んでいます…');
        try {
            const engine = root.HistoryFlowV2;
            const passage = await root.HistoryFlowV2Catalog.loadPassage(entry);
            if (!isCurrent(version)) return;
            const pattern = patternId ? passage.patterns.find(item => item.id === patternId && item.reviewed) : engine.selectPattern(passage, {
                previousId, preferredBlankIds, format: run.filters.format, difficulty: run.filters.difficulty,
                rng: engine.seededRandom(seed + ':pattern')
            });
            if (!pattern) throw new Error('出題パターンが見つかりません。');
            const exercise = engine.compile(passage, pattern.id, engine.seededRandom(seed + ':choices'));
            lastPattern.set(entry.id, pattern.id);
            lastPassageId = entry.id;
            exerciseState = { exercise, answers: Object.create(null), blanks: new Map(), active: null, grade: null,
                ticket: demo?.capture() };
            renderExercise();
        } catch (_) {
            if (isCurrent(version)) loadFailed('演習の長文を読み込めませんでした。接続を確認してください。', loadExercise);
        }
    }

    function renderExercise() {
        const { exercise, blanks } = exerciseState;
        node('WorkTitle').textContent = exercise.passage.title;
        node('Review').hidden = true;
        for (const id of ['Answered', 'Passage', 'FindUnanswered', 'Submit']) node(id).hidden = false;
        resetEditor();
        const passage = node('Passage');
        let paragraph = element('p');
        passage.replaceChildren(paragraph);
        for (const segment of exercise.segments) {
            if (typeof segment === 'string') {
                const parts = segment.split(/\n[ \t]*\n(?:[ \t]*\n)*/);
                for (const [index, part] of parts.entries()) {
                    if (index > 0) {
                        paragraph = element('p');
                        passage.append(paragraph);
                    }
                    paragraph.append(document.createTextNode(part));
                }
            } else {
                const control = button('', 'flow-v2-blank', () => selectBlank(segment, true));
                control.dataset.blankId = segment.id;
                control.setAttribute('aria-controls', editor.id);
                paragraph.append(control);
                blanks.set(segment.id, control);
            }
        }
        selectBlank(exercise.blanks[0]);
        view('Work', `長文演習 ${run.index + 1} / ${run.plan.length} 題`);
        focus(node('WorkTitle'));
    }

    function saveAnswer(value) {
        const { active, answers, grade } = exerciseState;
        if (grade) return;
        if (value) answers[active.id] = value;
        else delete answers[active.id];
        refreshAnswers();
    }

    function refreshAnswers() {
        const { exercise, active, answers, blanks } = exerciseState;
        let answered = 0;
        for (const blank of exercise.blanks) {
            const value = (answers[blank.id] || '').trim();
            if (value) answered += 1;
            const control = blanks.get(blank.id);
            control.setAttribute('aria-pressed', String(blank.id === active.id));
            control.setAttribute('aria-label', `空欄 ${blank.ordinal}、${value || '未解答'}`);
            control.replaceChildren(element('span', `［${blank.ordinal}］`, 'flow-v2-blank-index'));
            if (value) control.append(document.createTextNode(' ' + value));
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
        node('Clear').disabled = !answers[active.id];
        node('Submit').disabled = answered !== exercise.blanks.length;
        node('FindUnanswered').disabled = answered === exercise.blanks.length;
    }

    function selectBlank(blank, moveFocus = false) {
        const state = exerciseState;
        if (!state || state.grade || !blank) return;
        if (state.active?.id !== blank.id) {
            state.active = blank;
            const choices = blank.format === 'bank' ? state.exercise.bank : blank.choices || [];
            const options = node('Options');
            options.classList.toggle('is-long', choices.some(value => value.length > 26 || value.includes('\n')));
            options.replaceChildren(...choices.map(choice => {
                const option = button(choice, 'flow-v2-choice', () => saveAnswer(choice));
                option.dataset.choice = choice;
                option.append(element('span', '', 'flow-v2-used'));
                return option;
            }));
            node('InputLabel').hidden = blank.format !== 'text';
            node('Input').value = state.answers[blank.id] || '';
            node('EditorTitle').textContent = `空欄 ${blank.ordinal} · ${ { choice: '個別選択', bank: '共通語群', text: '記述式' }[blank.format] }`;
            const hint = node('EditorHint');
            hint.hidden = blank.format !== 'bank';
            hint.textContent = state.exercise.pattern.allow_reuse ? '語群の語句は複数の空欄に使えます。' : '語群の語句はそれぞれ1回使えます。';
            const index = state.exercise.blanks.findIndex(item => item.id === blank.id);
            node('BlankPrev').disabled = index === 0;
            node('BlankNext').disabled = index === state.exercise.blanks.length - 1;
            state.blanks.get(blank.id).parentElement.after(editor);
            editor.hidden = false;
            refreshAnswers();
        }
        if (moveFocus) focus(blank.format === 'text' ? node('Input') : node('EditorTitle'));
    }

    function moveBlank(offset) {
        const { exercise, active } = exerciseState;
        const index = exercise.blanks.findIndex(blank => blank.id === active.id);
        selectBlank(exercise.blanks[index + offset], true);
    }

    function findUnanswered() {
        const { exercise, active, answers } = exerciseState;
        const blanks = exercise.blanks;
        const index = blanks.findIndex(blank => blank.id === active.id);
        const next = [...blanks.slice(index + 1), ...blanks.slice(0, index + 1)]
            .find(blank => !(answers[blank.id] || '').trim());
        if (next) selectBlank(next, true);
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
            item.append(element('strong', result.correct ? `正解 · ${result.answer}` : `不正解 · 正答 ${result.answer}`));
            if (!result.correct) item.append(element('p', `あなたの解答 ${result.given}`));
            item.append(element('p', result.explanation));
            if (result.distractorExplanation) item.append(element('p', result.distractorExplanation));
            details.append(item);
        }
        const finished = element('div', undefined, 'flow-v2-prose');
        paragraphs(finished, exercise.completed);
        const reviewBody = node('ReviewBody');
        reviewBody.replaceChildren(section('空欄ごとの解説', details), section('正解を埋めた本文', finished),
            section('長文全体の解説', element('p', passage.explanation)));

        if (passage.timeline?.length) {
            const timeline = element('ol', undefined, 'flow-v2-timeline');
            for (const event of [...passage.timeline].sort((a, b) => a.year - b.year)) {
                timeline.append(element('li', `${yearLabel(event.year)} · ${event.label}`));
            }
            reviewBody.append(section('年表', timeline));
        }
        const relations = passage.relationships?.filter(relation => relation.label) || [];
        if (relations.length) {
            const list = element('ul');
            for (const relation of relations) {
                const item = element('li');
                item.append(element('strong', relationLabels[relation.type]), document.createTextNode(` · ${relation.label}`));
                list.append(item);
            }
            reviewBody.append(section('歴史知識のつながり', list));
        }
        const related = [...new Set([...(passage.history_question_ids || []), ...grade.results.flatMap(result => result.history_question_ids || [])])];
        if (related.length) reviewBody.append(linkedQuestions(related));

        for (const id of ['Answered', 'Passage', 'FindUnanswered', 'Submit']) node(id).hidden = true;
        editor.hidden = true;
        node('Next').textContent = run.index + 1 === run.plan.length ? '演習結果を見る' : '次の長文へ';
        node('Review').hidden = false;
        focus(node('ReviewTitle'));
    }

    function submit() {
        const state = exerciseState;
        if (!state || state.grade) return;
        const grade = root.HistoryFlowV2.grade(state.exercise, state.answers);
        if (!grade) return;
        state.grade = grade;
        const { entry } = run.plan[run.index];
        attempts.set(entry.id, { perfect: grade.perfect, missedBlankIds: grade.results.filter(result => !result.correct).map(result => result.id) });
        run.completed.push({ entry, perfect: grade.perfect, correct: grade.correct, total: grade.total });
        renderGrade(grade);
        if (demo && state.ticket) {
            const payload = root.HistoryFlowV2History.attempt(state.exercise, grade, { ...state.ticket, mode: run.mode });
            void demo.save(state.ticket, payload);
        } else if (demoIdentity) {
            node('DemoStatus').textContent = 'この試行は履歴に保存されていません。次の演習を始める前に同期を確認してください。';
        }
    }

    function showHistory(items) {
        const report = node('DemoReport');
        const analysis = root.HistoryFlowV2History.summarize(items, catalog.entries);
        const titles = new Map(catalog.entries.map(entry => [entry.id, entry.title]));
        const units = new Map(catalog.units.map(unit => [unit.id, unit.title]));
        const names = { choice: '個別選択', bank: '共通語群', text: '記述式' };
        const percent = row => row.total ? Math.round(row.correct * 100 / row.total) + '%' : '—';
        report.replaceChildren(element('p', `直近90日・最大90試行 ／ 完全正答 ${analysis.perfect.correct}/${analysis.perfect.total}（${percent(analysis.perfect)}）／ 旧版 ${analysis.archived}試行`));
        const selection = ['choice', 'bank'].map(key => analysis.formats.get(key)).filter(Boolean)
            .reduce((sum, row) => ({ correct: sum.correct + row.correct, total: sum.total + row.total }), { correct: 0, total: 0 });
        const written = analysis.formats.get('text') || { correct: 0, total: 0 };
        const difference = selection.total >= 3 && written.total >= 3
            ? ` ／ 記述式 − 選択式 ${Math.round(100 * (written.correct / written.total - selection.correct / selection.total))}ポイント`
            : ' ／ 比較のためのデータ不足';
        report.append(element('p', `選択式 ${percent(selection)}（${selection.total}件） ／ 記述式 ${percent(written)}（${written.total}件）${difference}`));
        const groups = [
            ['原文', analysis.passages, id => titles.get(id)], ['単元', analysis.units, id => units.get(id)],
            ['空欄', analysis.blanks, id => id.replace(/^[^/]+/, key => titles.get(key) || key)],
            ['知識', analysis.knowledge], ['属性', analysis.attributes],
            ['解答形式', analysis.formats, id => names[id]]
        ];
        for (const [label, rows, name = id => id] of groups) {
            if (!rows.size) continue;
            const group = element('details');
            const list = element('ul');
            for (const score of rows.values()) {
                const last = new Date(score.last).toLocaleString('ja-JP', { dateStyle: 'short', timeStyle: 'short' });
                const perfect = score.attempts ? ` ／ 完全正答 ${score.perfect}/${score.attempts}` : '';
                list.append(element('li', `${name(score.id) || score.id} · ${percent(score)} · ${score.total}観測 · 最終 ${last}${perfect}${score.total < 3 ? ' · 判定データ不足' : ''}`));
            }
            group.append(element('summary', label), list);
            report.append(group);
        }
        const untouched = element('details');
        const unread = element('ul');
        for (const item of analysis.untouched) {
            unread.append(element('li', item.title));
        }
        untouched.append(element('summary', `集計範囲で未演習 ${analysis.untouched.length}題`), unread);
        report.append(untouched);
        const allowed = new Map(catalog.entries.map(entry => [entry.id, entry.revision]));
        recommended = root.HistoryFlowV2History.recommendation(analysis, (root.HISTORY_FLOW_DEMO_INDEX || [])
            .filter(entry => allowed.get(entry.id) === entry.revision));
        node('DemoReview').hidden = !recommended;
        if (recommended) node('DemoReview').textContent = `優先復習 · ${titles.get(recommended.passageId)}`;
    }

    if (demo) {
        node('Demo').hidden = false;
        node('DemoStatus').hidden = false;
        node('SessionNote').textContent = 'デモにログインすると、長文の採点結果をデモ環境に保存します。';
        demo.observe(info => {
            if (demoIdentity !== info.email || info.resetting) {
                demoRequest += 1;
                recommended = undefined;
                node('DemoReport').replaceChildren();
                node('DemoReview').hidden = true;
            }
            demoIdentity = info.email;
            node('DemoLogin').hidden = Boolean(info.email);
            node('DemoAccount').hidden = !info.email;
            node('DemoLoad').disabled = !info.ready;
            node('DemoRetry').disabled = !info.email;
            node('DemoReset').disabled = !info.ready && !info.resetting;
            node('DemoIdentity').textContent = info.email || '';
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
                if (request === demoRequest && catalog) showHistory(items);
            } catch (_) {
                if (request === demoRequest) node('DemoStatus').textContent = '履歴を取得できませんでした。再試行してください。';
            }
        });
        node('DemoReset').addEventListener('click', async () => {
            if (!root.confirm('デモの長文履歴をすべて消去しますか？')) return;
            try { await demo.reset(); }
            catch (_) { node('DemoStatus').textContent = '消去を完了できませんでした。再開できます。'; }
        });
        node('DemoReview').addEventListener('click', () => {
            const entry = catalog?.entries.find(item => item.id === recommended?.passageId);
            if (entry) beginRun([entry], { ...defaultSettings, count: '1' }, { mode: 'long_review', patternId: recommended.patternId });
        });
    }

    function next() {
        if (!exerciseState?.grade) return;
        exerciseState = undefined;
        run.index += 1;
        if (run.index < run.plan.length) {
            loadExercise();
            return;
        }
        const totals = run.completed.reduce((sum, result) => ({
            perfect: sum.perfect + Number(result.perfect), correct: sum.correct + result.correct, slots: sum.slots + result.total
        }), { perfect: 0, correct: 0, slots: 0 });
        node('SummaryText').textContent = `長文 ${run.completed.length}題 ／ 完全正答 ${totals.perfect}題 ／ 空欄 ${totals.correct} / ${totals.slots} 正解`;
        node('Mistakes').hidden = totals.perfect === run.completed.length;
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
    node('Read').addEventListener('click', beginReading);
    node('ReadPrev').addEventListener('click', () => { reading.index -= 1; readCurrent(); });
    node('ReadNext').addEventListener('click', () => { reading.index += 1; readCurrent(); });
    node('ReadPractice').addEventListener('click', () => beginRun([reading.entries[reading.index]], reading.filters));
    node('Start').addEventListener('click', () => {
        const filters = settings();
        beginRun(candidates(filters), filters);
    });
    node('Input').addEventListener('input', event => saveAnswer(event.target.value));
    node('Clear').addEventListener('click', () => {
        node('Input').value = '';
        if (exerciseState.active.format === 'text') focus(node('Input'));
        else focus(node('EditorTitle'));
        saveAnswer('');
    });
    node('Locate').addEventListener('click', () => focus(exerciseState.blanks.get(exerciseState.active.id)));
    node('BlankPrev').addEventListener('click', () => moveBlank(-1));
    node('BlankNext').addEventListener('click', () => moveBlank(1));
    node('Submit').addEventListener('click', submit);
    node('FindUnanswered').addEventListener('click', findUnanswered);
    node('Next').addEventListener('click', next);
    node('Retry').addEventListener('click', () => beginRun(run.plan.map(item => item.entry), run.filters, { mode: 'retry' }));
    node('Mistakes').addEventListener('click', () => beginRun(
        run.completed.filter(result => !result.perfect).map(({ entry }) => entry), run.filters, { review: true }));
})(window);
