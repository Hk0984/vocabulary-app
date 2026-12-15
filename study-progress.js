(function (root) {
    'use strict';

    const core = root.StudyProgressCore;
    const storage = root.StudyProgressStorage;
    const element = id => document.getElementById('learning' + id);
    const dashboard = document.getElementById('learningDashboard');
    if (!dashboard) return;
    const form = element('Entry');
    const goalsForm = element('GoalForm');
    const subjectForm = element('SubjectGoal');
    const field = (form, name) => form.elements.namedItem(name);
    const tabButtons = [...dashboard.querySelectorAll('[data-learning-tab]')];
    const labels = { overview: 'Overview', analysis: 'Analysis', records: 'Records' };
    const [recordType, goalType] = ['record', 'goal'];
    const local = name => { try { return root[name]; } catch (_) { return undefined; } };
    const today = () => core.dayOf(Date.now());
    const visible = () => document.visibilityState === 'visible' && document.hasFocus();
    let owner = core.id();
    try {
        const tab = local('sessionStorage');
        if (performance.getEntriesByType('navigation')[0]?.type === 'reload') {
            owner = tab?.getItem(storage.base + 'tab') ?? owner;
        }
        tab?.setItem(storage.base + 'tab', owner);
    } catch (_) { /* Recovery can still use the durable draft if available. */ }
    const studyPages = { vocabulary: 'studyPage', qa: 'historyPage', flow: 'flowV2Page', legacy: 'flowPage' };
    let account, view = 'overview', screenOpen = false, pageId, range, cache, edit, editGoal, readNumber = 0, pageSize = 30;
    let refreshTimer, timer, usageTimer, recoveryTimer;
    let stopwatch, stopwatchTick, overlapConfirmed;
    const totalGoalDraft = new Map();
    const tracker = core.recorder({ checkpoint: (session, rows) => account?.store.checkpoint(session, rows, owner) });

    function node(tag, text, className) {
        const item = document.createElement(tag);
        if (text !== undefined) item.textContent = text;
        if (className) item.className = className;
        return item;
    }

    function button(text, action, style = 'study-link') {
        const control = node('button', text, style);
        control.type = 'button';
        control.addEventListener('click', action);
        return control;
    }

    function selectedRange() {
        const day = today();
        const period = element('Period').value;
        if (period === 'custom' && range) return range;
        const [week] = core.ranges(day).week;
        return [period === 'today' ? day : period === 'week' ? week : period === '90' ? day - 89 : core.month(day), day];
    }

    function requiredRange() {
        const [start, end] = selectedRange();
        const day = today();
        const recent = Math.min(core.month(day), day - 29);
        if (view === 'overview') return [[recent, day]];
        return end < recent - 1 ? [[recent, day], [start, end]] : [[Math.min(start, recent), day]];
    }

    function profile() {
        return account?.store.items(goalType) ?? [];
    }

    const goalBy = scope => profile().find(goal => goal.scope === scope);
    const duration = ms => core.times(ms).toLocaleString('ja-JP') + '分';
    const byDate = (a, b) => b.day - a.day || (b.endedAt ?? b.loggedAt ?? 0) - (a.endedAt ?? a.loggedAt ?? 0) || b.id.localeCompare(a.id);

    function goalsFor(records, from, to, exact = false) {
        const currentDays = core.ranges(today());
        const counted = core.credited(records.filter(core.counted));
        const totals = (period, subject) => counted.reduce((total, row) => total +
            (row.day >= period[0] && row.day <= period[1] && (!subject || row.subject === subject) ? row.activeMs : 0), 0);
        const days = to - from + 1;
        return profile().filter(goal => goal.minutes > 0)
            .sort((a, b) => a.id === 'daily' ? -1 : b.id === 'daily' ? 1 : a.id === 'weekly' ? -1 : b.id === 'weekly' ? 1 : a.name.localeCompare(b.name, 'ja'))
            .map(goal => {
                const period = exact ? currentDays[goal.scope === 'daily' ? 'today' : 'week'] : [from, to];
                return core.goalProgress(goal, totals(period, goal.name), exact ? 1 : days / (goal.scope === 'daily' ? 1 : 7));
            });
    }

    function resetForm() {
        form.hidden = true;
        form.reset();
        edit = undefined;
        overlapConfirmed = undefined;
        element('EntryError').hidden = true;
        element('ScoreFields').open = false;
    }

    function startEdit(row) {
        resetForm();
        edit = row;
        form.hidden = false;
        element('Reuse').hidden = Boolean(row) || !recentEntry();
        element('EntryTitle').textContent = row ? '外部学習を編集' : '外部学習を記録';
        field(form, 'date').value = core.dateOf(row?.day ?? today());
        field(form, 'date').max = core.dateOf(today());
        field(form, 'date').min = '2000-01-01';
        for (const name of ['subject', 'material', 'note']) field(form, name).value = row?.[name] ?? '';
        field(form, 'category').value = row?.format ?? 'その他';
        if (row?.note) field(form, 'note').value = row.note.replace(core.timerNote, '').replace(core.manualNote, '');
        if (row) field(form, 'minutes').value = core.times(row.activeMs);
        if (row?.offered) {
            for (const name of ['offered', 'answered', 'correct']) field(form, name).value = row[name];
            element('ScoreFields').open = true;
        }
        if (!row && stopwatch?.category) field(form, 'category').value = stopwatch.category;
        if (!row && stopwatch?.ended) {
            field(form, 'date').value = core.dateOf(core.dayOf(stopwatch.first));
            field(form, 'minutes').value = Math.floor(stopwatch.ms / 60000) || '';
            if (stopwatch.values.every(Boolean)) applyPair(stopwatch.values);
        }
        renderStopwatch();
        renderFavorites();
        field(form, row ? 'material' : 'subject').focus();
    }

    function recentEntry() {
        return account?.store.items(recordType).filter(row => row.source === 'manual')
            .sort((a, b) => (b.loggedAt ?? 0) - (a.loggedAt ?? 0) || byDate(a, b))[0];
    }

    const localKey = name => `study-external:v1:${encodeURIComponent(account.uid)}:${name}`;
    function getLocal(name, fallback) {
        if (!account) return fallback;
        try { return JSON.parse(local('localStorage')?.getItem(localKey(name))) ?? fallback; }
        catch (_) { return fallback; }
    }
    function putLocal(name, value) {
        if (!account) return;
        try { local('localStorage')?.setItem(localKey(name), JSON.stringify(value)); }
        catch (_) {
            element('EntryError').textContent = 'この端末に入力内容を保持できません。画面を開いたまま保存してください。';
            element('EntryError').hidden = false;
        }
    }
    function pair() {
        return ['subject', 'material'].map(name => field(form, name).value.trim());
    }
    function applyPair(values) {
        ['subject', 'material'].forEach((name, index) => { field(form, name).value = values[index]; });
    }
    function renderFavorites() {
        const control = element('Favorite');
        if (!control) return;
        const favorites = getLocal('favorites', []);
        const makeOptions = pairs => pairs.map(values => {
            const option = node('option', values.join(' · '));
            option.value = JSON.stringify(values);
            return option;
        });
        const recent = new Map();
        for (const row of (account?.store.items(recordType) ?? []).filter(row => row.source === 'manual').sort(byDate)) {
            const pair = [row.subject, row.material];
            if (!favorites.some(item => item.every((value, index) => value === pair[index]))) recent.set(JSON.stringify(pair), pair);
            if (recent.size >= 5) break;
        }
        const group = (name, pairs) => {
            const options = node('optgroup');
            options.label = name;
            options.append(...makeOptions(pairs));
            return options;
        };
        control.replaceChildren(new Option('選択…', ''), group('登録済み', favorites), group('最近使用', [...recent.values()]));
    }
    function favorite(remove) {
        const values = remove ? JSON.parse(element('Favorite').value || 'null') : pair();
        if (!values?.every(Boolean)) return;
        const current = getLocal('favorites', []).filter(item => !item.every((value, index) => value === values[index]));
        putLocal('favorites', remove ? current : [values, ...current].slice(0, 24));
        renderFavorites();
    }
    function renderStopwatch() {
        if (!element('TimerValue')) return;
        const running = Boolean(stopwatch && stopwatch.started !== null);
        const seconds = stopwatch ? Math.floor(core.elapsed(stopwatch, Date.now()) / 1000) : 0;
        element('TimerValue').value = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
        element('TimerStart').disabled = running || Boolean(edit);
        element('TimerStart').textContent = stopwatch && !stopwatch.ended ? '再開' : '開始';
        element('TimerPause').disabled = !running;
        element('TimerStop').disabled = !stopwatch || Boolean(stopwatch.ended) || Boolean(edit);
    }
    function tickStopwatch() {
        clearInterval(stopwatchTick);
        renderStopwatch();
        if (stopwatch?.started != null) stopwatchTick = setInterval(renderStopwatch, 1000);
    }
    function controlStopwatch(action) {
        if (!account || edit) return;
        const at = Date.now();
        if (action === 'start') {
            if (!stopwatch || stopwatch.ended) stopwatch = { id: core.id(), first: at, started: null, ms: 0, spans: [], category: field(form, 'category').value, values: pair() };
            stopwatch.started ??= at;
        } else if (stopwatch) {
            if (stopwatch.started !== null && at > stopwatch.started) stopwatch.spans?.push(stopwatch.started, at);
            stopwatch.ms = core.elapsed(stopwatch, at);
            stopwatch.started = null;
            if (action === 'stop') {
                stopwatch.ended = at;
                field(form, 'date').value = core.dateOf(core.dayOf(stopwatch.first));
                field(form, 'minutes').value = Math.floor(stopwatch.ms / 60000) || '';
                field(form, 'startTime').value = '';
                if (stopwatch.values.every(Boolean) && !pair().every(Boolean)) applyPair(stopwatch.values);
            }
        }
        putLocal('timer', stopwatch);
        tickStopwatch();
    }

    function refreshOptions(records) {
        const recent = records.filter(row => row.source === 'manual').sort(byDate);
        const options = (id, names) => element(id).replaceChildren(...[...new Set(names)].slice(0, 40).map(name => {
            const option = node('option');
            option.value = name;
            return option;
        }));
        options('Subjects', [...recent.map(row => row.subject).slice(0, 10), ...core.subjects,
            ...profile().filter(goal => goal.scope === 'subject').map(goal => goal.name), ...recent.map(row => row.subject)]);
        options('Materials', recent.map(row => row.material));
    }

    function syncStatus() {
        if (!account) return;
        const { state, pending, conflicts, durable } = account.store.status();
        const messages = {
            disabled: '同期は現在利用できません。この端末に記録します。',
            offline: 'オフラインです。この端末に記録します。',
            error: '同期できませんでした。通信を確認して再試行できます。',
            syncing: '同期中…',
            ready: cache?.partial ? '取得できた記録を表示しています。件数上限に達した場合は期間を絞ってください。' : '同期できます。',
            idle: 'この端末の記録を表示しています。'
        };
        element('SyncStatus').textContent = [messages[state], pending ? `未同期 ${pending}件` : '',
            !durable ? '端末に保存できません。閉じる前に同期してください。' : ''].filter(Boolean).join(' ');
        const conflictsPanel = element('Conflicts');
        conflictsPanel.hidden = !conflicts.length;
        conflictsPanel.replaceChildren(...conflicts.flatMap(({ type, id, row }) => {
            const existing = account.store.items(type, true).find(item => item.id === id);
            const desc = existing?.material ?? existing?.name ?? row?.material ?? row?.name ?? (id === 'daily' ? '1日の目標' : '1週間の目標');
            const resolve = keep => {
                account.store.resolve(type, id, keep);
                changed();
            };
            return [node('p', `${desc || '学習目標'}は別の端末で更新されました。`), button('同期先の内容を使う', () => resolve(false)),
                button('この端末の編集を適用', () => resolve(true))];
        }));
    }

    function stat(name, value) {
        const item = node('div');
        item.append(node('dt', name), node('dd', duration(value)));
        return item;
    }

    function rows(target, entries, canEdit = false) {
        target.replaceChildren(...entries.map(row => {
            const item = node('li');
            const head = node('div', undefined, 'learning-row');
            const names = node('div');
            const method = row.provisional ? row.format + '（未確定）'
                : core.timerNote.test(row.note ?? '') ? row.format + ' · タイマー計測' : row.format;
            names.append(node('strong', row.material), node('p', [core.dateOf(row.day), row.subject, row.unit, method].filter(Boolean).join(' · '), 'study-muted'));
            head.append(names, node('span', duration(row.activeMs)));
            item.append(head);
            if (row.offered) item.append(node('p', core.outcomeText(row.kind, row), 'study-muted'));
            const note = row.note?.replace(core.timerNote, '').replace(core.manualNote, '');
            if (note) item.append(node('p', note, 'learning-note'));
            if (canEdit && row.source === 'manual') {
                const actions = node('div', undefined, 'learning-toolbar justify-start');
                actions.append(button('編集', () => startEdit(row)), button('削除', () => {
                    if (!root.confirm(`「${row.material}」の記録を削除しますか？`)) return;
                    account.store.save(recordType, row, true, row.revision);
                    if (edit?.id === row.id) resetForm();
                    changed();
                }));
                item.append(actions);
            }
            return item;
        }));
        if (!entries.length) target.append(node('li', '表示期間に学習記録はありません。', 'study-muted'));
    }

    function showUsage() {
        const usage = account.store.usage(today());
        element('Usage').textContent = usage
            ? 'アプリ利用 ' + duration(usage.total) + '（うち無操作 ' + duration(usage.idle) + '）' +
                (account.usageDay === today() ? '' : ' · 端末の記録')
            : 'アプリ利用 · 未取得';
        if (account.hasDraft) element('Usage').textContent += ' · 未確定の学習あり';
    }

    function overview(records) {
        const day = today();
        const daily = core.summarize(records, day, day);
        account.hasDraft = daily.records.some(row => row.provisional);
        showUsage();
        const week = core.summarize(records, day - 6, day);
        element('Totals').replaceChildren(stat('今日合計', daily.total.activeMs),
            stat('アプリ内', daily.total.app), stat('外部', daily.total.manual));
        const periods = core.ranges(day);
        const periodTotal = ([from, to]) => core.summarize(records, from, to).total;
        const monthly = periodTotal(periods.month);
        element('Periods').textContent = '今週 ' + duration(periodTotal(periods.week).activeMs) +
            ' · 今月 ' + duration(monthly.activeMs) + '（アプリ内 ' + duration(monthly.app) + ' ／ 外部 ' + duration(monthly.manual) + '）';
        element('Split').replaceChildren(node('h4', '今日の科目別'), bars(daily.subjects),
            node('h4', '過去7日間 · ' + duration(week.total.activeMs)), bars(week.series, date => date.slice(5).replace('-', '/')));
        const goals = goalsFor(records, day, day, true);
        element('GoalList').replaceChildren(...goals.map(goal => {
            const item = node('li');
            const progress = node('progress');
            progress.max = goal.targetMinutes;
            progress.value = Math.min(goal.actualMinutes, goal.targetMinutes);
            progress.setAttribute('aria-label', goal.label + 'の達成度');
            item.append(node('strong', goal.label), node('span', ` ${goal.actualMinutes} / ${goal.targetMinutes}分 · ${goal.rate}%`),
                progress, node('p', goal.remainingMinutes ? `残り ${goal.remainingMinutes}分` : '達成', 'study-muted'));
            return item;
        }));
        if (!goals.length) element('GoalList').append(node('li', '目標は未設定です。', 'study-muted'));
        if (!element('GoalEditor').open) fillGoalForm();
        const subjects = profile().filter(goal => goal.scope === 'subject');
        element('SubjectsList').replaceChildren(...subjects.map(goal => {
            const item = node('li', undefined, 'learning-row');
            item.append(node('span', goal.name + (goal.minutes ? ` · 週${goal.minutes}分` : '')), button('編集', () => {
                editGoal = goal;
                field(subjectForm, 'subject').value = goal.name;
                field(subjectForm, 'minutes').value = goal.minutes;
                element('GoalCancel').hidden = false;
                field(subjectForm, 'subject').focus();
            }), button('一覧から外す', () => {
                account.store.save(goalType, goal, true, goal.revision);
                if (editGoal?.id === goal.id) clearSubjectForm();
                changed();
            }));
            return item;
        }));
        rows(element('Recent'), [...records].sort(byDate).slice(0, 5));
    }

    function fillGoalForm() {
        for (const scope of ['daily', 'weekly']) {
            const goal = goalBy(scope);
            totalGoalDraft.set(scope, goal);
            field(goalsForm, scope).value = goal?.minutes ?? 0;
        }
    }

    function clearSubjectForm() {
        editGoal = undefined;
        subjectForm.reset();
        element('GoalCancel').hidden = true;
    }

    function bars(entries, nameOf = name => name) {
        const list = node('ul', undefined, 'learning-bars');
        const max = Math.max(1, ...entries.map(([, row]) => row.activeMs));
        for (const [name, row] of entries) {
            const item = node('li');
            const bar = node('span', undefined, 'learning-bar');
            bar.style.setProperty('--share', row.activeMs / max * 100 + '%');
            bar.setAttribute('aria-hidden', 'true');
            item.append(node('span', nameOf(name)), bar, node('span', duration(row.activeMs)));
            list.append(item);
        }
        if (!entries.length) return node('p', '表示期間に学習記録はありません。', 'study-muted');
        return list;
    }

    function scores(entries, includeEmpty = false) {
        const list = node('ul', undefined, 'learning-list');
        for (const [name, value] of entries) {
            const outcomes = Object.entries(value.kinds).filter(([kind, row]) => kind !== 'reading' && row.offered);
            if (!outcomes.length && !includeEmpty) continue;
            const row = node('li');
            row.append(node('strong', name), ...outcomes.map(([kind, metrics]) => node('p', core.outcomeText(kind, metrics), 'study-muted')));
            if (!outcomes.length) row.append(node('p', '対象の解答なし', 'study-muted'));
            list.append(row);
        }
        if (!list.children.length) return node('p', '集計できる成績はありません。', 'study-muted');
        return list;
    }

    function analysis(report) {
        const points = report.records.length ? report.series : [];
        const trend = element('Trend');
        const shown = points.length > 31 ? points.slice(-31) : points;
        trend.replaceChildren(bars(shown));
        if (points.length > 31) {
            const details = node('details', undefined, 'study-details');
            details.append(node('summary', '期間内の全データを表示'), bars(points));
            trend.append(details);
        }
        const breakdown = element('Breakdown');
        const share = [['アプリ内', { activeMs: report.total.app }], ['外部', { activeMs: report.total.manual }]];
        breakdown.replaceChildren(node('h3', '学習時間の内訳'), node('h4', 'アプリ内・外部'), bars(share),
            node('h4', '科目別'), bars(report.subjects), node('h4', '教材別'), bars(report.materials));
        element('Scores').replaceChildren(scores(report[element('ScoreGroup').value]));
        element('Accuracy').replaceChildren(scores(report.series));
    }

    function render() {
        if (!account || !screenOpen) return;
        syncStatus();
        const records = account.store.items(recordType);
        refreshOptions(records);
        const highlights = element('Observations');
        if (highlights) highlights.replaceChildren(...observations(records).map(message => node('li', message)));
        if (view === 'overview') { overview(records); return; }
        const [from, to] = selectedRange();
        const report = core.summarize(records, from, to, element('Step').value);
        if (view === 'analysis') analysis(report);
        else {
            const entries = records.filter(row => row.day >= from && row.day <= to).sort(byDate);
            rows(element('RecordList'), entries.slice(0, pageSize), true);
            element('More').hidden = entries.length <= pageSize;
        }
    }

    async function load(force = false) {
        if (!account || !screenOpen) return;
        const ranges = requiredRange();
        if (!force && cache && Date.now() - cache.checkedAt < 60_000 &&
            ranges.every(([from, to]) => cache.ranges.some(([a, b]) => a <= from && b >= to))) {
            render();
            return;
        }
        const request = ++readNumber;
        const context = account;
        const day = today();
        context.usageDay = undefined;
        void context.store.readUsage(day).then(complete => {
            if (context !== account || request !== readNumber || !complete) return;
            context.usageDay = day;
            if (screenOpen) showUsage();
        }).catch(() => { /* Retain the explicitly labelled local view. */ });
        const work = account.store.load(ranges);
        syncStatus();
        const result = await work;
        if (request !== readNumber) return;
        cache = { ranges, ...result };
        render();
    }

    function switchTab(tab) {
        view = tab;
        pageSize = 30;
        tabButtons.forEach(control => control.setAttribute('aria-pressed', String(control.dataset.learningTab === tab)));
        for (const [name, section] of Object.entries(labels)) element(section).hidden = name !== tab;
        element('Range').hidden = tab === 'overview';
        element('Export').hidden = tab === 'overview';
        element('ExportPreview').hidden = true;
        element('ExportText').value = '';
        if (element('ExportCopy')) element('ExportCopy').hidden = true;
        if (element('ExportCopyStatus')) element('ExportCopyStatus').textContent = '';
        render();
        void load();
    }

    function syncSoon() {
        clearTimeout(refreshTimer);
        refreshTimer = setTimeout(() => {
            if (account) void account.store.flush();
        }, 400);
    }

    function changed() {
        render();
        syncSoon();
    }

    function finish(sync = true) {
        const session = tracker.runId();
        const records = tracker.finish();
        if (session && account) {
            account.store.finish(session, records);
            if (sync) syncSoon();
        }
        clearInterval(timer);
        timer = undefined;
    }

    function publishDraft() {
        const session = tracker.runId();
        if (!session || !account) return;
        account.store.publishDraft(session);
        void account.store.flush();
    }

    function start(channel) {
        if (!account || pageId !== studyPages[channel]) return;
        finish();
        tracker.start(channel);
        let last = Date.now();
        timer = setInterval(() => {
            foreground();
            tracker.tick();
            const now = Date.now();
            if (now - last >= 300_000 || core.dayOf(last) !== core.dayOf(now)) {
                last = now;
                publishDraft();
            }
        }, core.CAPTURE_INTERVAL);
    }

    function present(meta, options) {
        tracker.present({
            subject: core.label(meta.subject, 40), material: core.label(meta.material),
            genre: core.label(meta.genre), unit: core.label(meta.unit, 80), kind: meta.kind, format: core.label(meta.format, 40),
            ...(meta.materialId ? { materialId: meta.materialId } : {})
        }, options, visible());
    }

    function attach(db, user) {
        const uid = user && !user.isAnonymous && (user.providerData ?? []).some(item => item.providerId === 'password') ? user.uid : null;
        if (uid && account?.uid === uid) return;
        clearInterval(usageTimer);
        clearTimeout(recoveryTimer);
        account?.usage.foreground(false);
        finish(false);
        account?.store.clearCache();
        account = undefined;
        stopwatch = undefined;
        tickStopwatch();
        switchTab('overview');
        cache = range = undefined;
        readNumber++;
        clearTimeout(refreshTimer);
        resetForm();
        clearSubjectForm();
        element('GoalEditor').open = false;
        element('Export').open = false;
        element('ExportPreview').hidden = true;
        element('ExportText').value = '';
        for (const id of ['Recent', 'RecordList', 'Subjects', 'Materials', 'Conflicts', 'Scores', 'Accuracy',
            'GoalList', 'SubjectsList', 'Split', 'Usage', 'Periods', 'Totals', 'Trend', 'Breakdown']) {
            element(id).replaceChildren();
        }
        element('Period').value = 'month';
        element('Custom').hidden = true;
        element('RangeError').hidden = true;
        element('SyncStatus').textContent = '';
        element('Access').hidden = Boolean(uid);
        element('Account').hidden = !uid;
        if (!uid) return;
        const context = { uid };
        const backend = typeof db?.collection === 'function' ? storage.cloud(db, uid) : undefined;
        context.store = storage.store({ storage: local('localStorage'), backend, uid, current: () => account === context,
            notify: render });
        account = context;
        context.usage = core.usageRecorder({
            checkpoint: context.store.usageCheckpoint,
            seal(row) {
                context.store.sealUsage(row);
                syncSoon();
            }
        });
        context.usage.foreground(visible());
        let lastDay = today();
        usageTimer = setInterval(() => {
            context.usage.foreground(visible());
            context.usage.tick();
            if (lastDay !== today()) {
                lastDay = today();
                if (screenOpen) { render(); void load(true); }
                else if (pageId === 'sheetPage') void root.StudyDashboard?.refresh?.();
            }
            if (screenOpen && view === 'overview') showUsage();
        }, core.CAPTURE_INTERVAL);
        stopwatch = getLocal('timer', undefined);
        tickStopwatch();
        context.store.recover(owner);
        recoveryTimer = setTimeout(() => {
            context.store.recoverUsage();
            syncSoon();
        }, 31_000);
        if (screenOpen) void load(true);
        else syncSoon();
    }

    function page(id) {
        pageId = id;
        if (studyPages[tracker.channel()] !== id) finish();
        screenOpen = id === 'progressPage';
        if (screenOpen) account?.usage.tick();
        if (screenOpen) { render(); void load(); }
        else resetForm();
    }

    form.addEventListener('submit', event => {
        event.preventDefault();
        if (!account) return;
        const value = name => field(form, name).value.trim();
        const day = core.parseDay(value('date'));
        const score = ['offered', 'answered', 'correct'].map(value);
        const [offered, answered, correct] = score.map(Number);
        const subject = core.label(value('subject'), 40), material = core.label(value('material'));
        if (day === null || day > today() || !subject || !material || (score.some(Boolean) &&
            (!score.every(Boolean) || correct > answered || answered > offered))) {
            const error = element('EntryError');
            error.textContent = '学習日と内容を見直してください。成績を記録する場合は、出題数・解答数・正答数の3項目を入力してください。';
            error.hidden = false;
            return;
        }
        const minutes = Number(value('minutes')), activeMs = minutes * 60000;
        const measured = !edit && !value('startTime') && stopwatch?.ended && day === core.dayOf(stopwatch.first) && minutes === Math.floor(stopwatch.ms / 60000);
        if (!edit && stopwatch && !stopwatch.ended) {
            element('EntryError').textContent = '計測中のタイマーを終了してから保存してください。';
            element('EntryError').hidden = false;
            return;
        }
        const time = value('startTime');
        const preserved = edit && edit.day === day && edit.activeMs === activeMs && !time ? core.recordedInterval(edit) : null;
        const start = time ? core.startOf(day) + time.split(':').reduce((sum, part) => sum * 60 + Number(part), 0) * 60000 : null;
        const interval = measured ? [stopwatch.first, stopwatch.ended] : start !== null ? [start, start + activeMs] : preserved;
        const spans = measured ? core.timerSpans(stopwatch.spans, activeMs) : preserved ? edit.spans : interval;
        if (spans && (spans.at(-1) > core.startOf(day + 1) || spans.length > 2000)) {
            element('EntryError').textContent = '日本時間の日付ごとに分け、開始時刻と分数を入力してください。';
            element('EntryError').hidden = false;
            return;
        }
        const key = interval?.join(':');
        if (key !== overlapConfirmed && core.overlap(account.store.items(recordType), interval, edit?.id)) {
            overlapConfirmed = key;
            element('EntryError').textContent = '記録済みの時間帯と重なる可能性があります。時刻のある重複分は集計から除きます。保存する場合はもう一度押してください。';
            element('EntryError').hidden = false;
            return;
        }
        const stamp = interval ? `[${measured || (preserved && core.timerNote.test(edit.note)) ? '計測' : '開始'} ${interval.join('–')}]\n` : '';
        account.store.save(recordType, { ...core.empty(), id: edit?.id ?? (measured ? stopwatch.id : core.id()), source: 'manual', kind: 'manual',
            day, subject, material, genre: '外部学習', unit: '', format: value('category'), activeMs, ...(spans ? { spans } : {}),
            loggedAt: edit?.loggedAt ?? Date.now(),
            offered, answered, correct, note: stamp + core.label(value('note'), 1000 - stamp.length) }, false, edit?.revision);
        if (!edit && stopwatch?.ended) {
            stopwatch = undefined;
            putLocal('timer', null);
            tickStopwatch();
        }
        resetForm();
        changed();
        element('Add').focus();
    });

    goalsForm.addEventListener('submit', event => {
        event.preventDefault();
        if (!account) return;
        for (const scope of ['daily', 'weekly']) {
            const minutes = Number(field(goalsForm, scope).value);
            const draft = totalGoalDraft.get(scope);
            if ((draft?.minutes ?? 0) !== minutes) {
                account.store.save(goalType, { id: scope, scope, name: '', minutes }, false, draft?.revision ?? 0);
            }
        }
        fillGoalForm();
        changed();
    });

    subjectForm.addEventListener('submit', event => {
        event.preventDefault();
        if (!account) return;
        const name = core.label(field(subjectForm, 'subject').value, 40);
        if (!name) return;
        const subjects = profile().filter(goal => goal.scope === 'subject');
        const existing = editGoal ?? subjects.find(goal => goal.name === name);
        const control = field(subjectForm, 'subject');
        if (subjects.some(goal => goal.name === name && goal.id !== existing?.id) || (!existing && subjects.length >= 40)) {
            control.setCustomValidity('既存の科目と重複していないか、登録が40件以内かを確認してください。');
            control.reportValidity();
            return;
        }
        account.store.save(goalType, { id: existing?.id ?? core.id(), scope: 'subject', name, minutes: Number(field(subjectForm, 'minutes').value) },
            false, existing?.revision);
        clearSubjectForm();
        changed();
    });

    field(subjectForm, 'subject').addEventListener('input', event => event.target.setCustomValidity(''));
    element('GoalEditor').addEventListener('toggle', () => { if (!element('GoalEditor').open) fillGoalForm(); });
    element('GoalCancel').addEventListener('click', clearSubjectForm);
    element('Add').addEventListener('click', () => startEdit());
    element('Favorite')?.addEventListener('change', event => { if (event.target.value) applyPair(JSON.parse(event.target.value)); });
    element('Pin')?.addEventListener('click', () => favorite(false));
    element('Unpin')?.addEventListener('click', () => favorite(true));
    for (const [id, action] of [['TimerStart', 'start'], ['TimerPause', 'pause'], ['TimerStop', 'stop']]) {
        element(id)?.addEventListener('click', () => controlStopwatch(action));
    }
    element('Reuse').addEventListener('click', () => {
        const previous = recentEntry();
        if (!previous) return;
        field(form, 'subject').value = previous.subject;
        field(form, 'material').value = previous.material;
        field(form, 'minutes').focus();
    });
    element('Cancel').addEventListener('click', () => { resetForm(); element('Add').focus(); });
    element('Sync').addEventListener('click', () => void load(true));
    element('All').addEventListener('click', () => switchTab('records'));
    element('More').addEventListener('click', () => { pageSize += 30; render(); });
    element('Weakness').addEventListener('click', event => {
        event.preventDefault();
        const history = document.getElementById('flowV2Demo');
        if (!history.hidden) {
            history.open = true;
            document.getElementById('flowV2DemoTitle').focus();
            history.scrollIntoView({ block: 'start' });
        } else document.getElementById('flowV2HistoryUnavailable').scrollIntoView({ block: 'center' });
    });
    element('Review').addEventListener('click', () => {
        const review = document.getElementById('flowV2DemoReview');
        if (!review.hidden) review.click();
        else root.openStudyTop();
    });
    for (const control of tabButtons) control.addEventListener('click', () => switchTab(control.dataset.learningTab));
    for (const name of ['Step', 'ScoreGroup']) element(name).addEventListener('change', render);
    element('Period').addEventListener('change', () => {
        const custom = element('Period').value === 'custom';
        element('Custom').hidden = !custom;
        element('RangeError').hidden = true;
        if (custom) {
            const current = range ?? core.ranges(today()).month;
            element('From').value = core.dateOf(current[0]);
            element('To').value = core.dateOf(current[1]);
        }
        pageSize = 30;
        render();
        if (!custom) void load();
    });
    element('Apply').addEventListener('click', () => {
        const from = core.parseDay(element('From').value), to = core.parseDay(element('To').value);
        const error = element('RangeError');
        error.hidden = from !== null && to !== null && from <= to && to - from < 366 && to <= today();
        if (!error.hidden) { error.textContent = '今日までの366日以内で、開始日と終了日を指定してください。'; return; }
        range = [from, to];
        pageSize = 30;
        render();
        void load();
    });

    element('ExportActions').addEventListener('click', event => {
        const format = event.target.dataset.format;
        if (!account || !format) return;
        const [from, to] = selectedRange();
        const records = account.store.items(recordType);
        const report = core.summarize(records, from, to, element('Step').value);
        if (!cache || cache.partial || account.store.status().state !== 'ready') report.coverage = '端末にある記録を集計しています。';
        if (format === 'text') {
            const metrics = root.StudyDashboard?.planning?.() ?? {};
            report.planning = [
                metrics.available
                    ? `作成時点 · 選択方向の復習期限到達 ${metrics.due + metrics.overdue}問 · 未暗記 ${metrics.learning}問`
                    : '復習・暗記の件数は教材一覧を開くと集計されます。',
                `配信通史（この端末） 閲覧済み ${metrics.viewed ?? 0}件／未閲覧 ${metrics.unread ?? 0}件`,
                `未同期 ${account.store.status().pending}件`, ...observations(records)
            ];
        }
        const output = core.exportReport(report, goalsFor(records, from, to), format);
        if (format === 'text') {
            const textarea = element('ExportText');
            textarea.value = output;
            element('ExportPreview').hidden = false;
            if (element('ExportCopy')) element('ExportCopy').hidden = false;
            textarea.focus();
            textarea.select();
            return;
        }
        const href = URL.createObjectURL(new Blob([output], { type: format === 'csv' ? 'text/csv;charset=utf-8' : 'application/json' }));
        const download = node('a');
        download.href = href;
        download.download = `学習記録_${report.from}_${report.to}.${format}`;
        download.click();
        setTimeout(() => URL.revokeObjectURL(href), 30_000);
    });
    element('ExportCopy')?.addEventListener('click', async () => {
        const textarea = element('ExportText'), status = element('ExportCopyStatus'), context = account;
        try {
            await navigator.clipboard.writeText(textarea.value);
            if (context === account) status.textContent = 'コピーしました。';
        } catch (_) {
            if (context !== account) return;
            textarea.focus();
            textarea.select();
            status.textContent = '選択したテキストをコピーしてください。';
        }
    });

    function foreground() {
        tracker.foreground(visible());
        account?.usage.foreground(visible());
    }
    function background() {
        tracker.foreground(false);
        account?.usage.foreground(false);
        publishDraft();
        if (account) void account.store.flush();
    }
    for (const event of ['pointerdown', 'keydown', 'input', 'wheel', 'touchmove']) {
        document.addEventListener(event, () => {
            tracker.interact();
            account?.usage.interact();
        }, { capture: true, passive: true });
    }
    document.addEventListener('visibilitychange', () => document.hidden ? background() : foreground());
    document.addEventListener('freeze', background);
    document.addEventListener('resume', foreground);
    root.addEventListener('blur', background);
    root.addEventListener('focus', () => { foreground(); if (screenOpen) void load(); else syncSoon(); });
    root.addEventListener('pagehide', event => {
        background();
        if (!event.persisted) finish(false);
    });
    root.addEventListener('pageshow', () => { foreground(); syncSoon(); });
    root.addEventListener('online', () => { publishDraft(); if (screenOpen) void load(true); else syncSoon(); });
    root.addEventListener('offline', () => { if (screenOpen) void load(true); });
    root.addEventListener('storage', event => {
        if (account && event.key?.startsWith(storage.base + encodeURIComponent(account.uid) + ':')) render();
    });

    async function todayTime() {
        const context = account;
        if (!context) return 0;
        const day = today();
        const existing = cache?.ranges?.some(([from, to]) => from <= day && day <= to);
        if (!existing && (context.todayChecked !== day || Date.now() - context.todayCheckedAt > 60_000)) {
            context.todayChecked = day;
            context.todayCheckedAt = Date.now();
            context.todayLoad = context.store.load([[day, day]]);
        }
        await context.todayLoad;
        if (context !== account) return 0;
        return core.summarize(context.store.items(recordType), day, day).total.activeMs;
    }

    function currentGoals() {
        return goalsFor(account?.store.items(recordType) ?? [], today(), today(), true);
    }

    function observations(records) {
        return core.observations(records, today(), currentGoals(), root.StudyDashboard?.planning?.());
    }

    function chronicleViewed() {
        const delivery = root.StudyChronicle;
        if (!delivery || !account) return [];
        return account.store.items(recordType).filter(row => row.kind === 'reading' && row.format === delivery.format &&
            row.genre.startsWith(delivery.key('')) && row.offered).map(row => row.genre.slice(delivery.key('').length));
    }

    root.StudyProgress = { attach, page, start, present, finish, todayTime, currentGoals, chronicleViewed,
        openExternal() { root.showPage('progressPage'); if (account) startEdit(); },
        pause: tracker.pause, grade: tracker.grade };
})(window);
