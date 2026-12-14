(function (root) {
    'use strict';

    const byId = id => document.getElementById(id);
    const normalize = value => String(value ?? '').normalize('NFKC').trim().toLowerCase();
    const chosen = new Set(), contents = new Map(), deckRows = new Map();
    let catalogKey, pending, history = [], historyRequest, lastHistoryRead = 0, browserMaterial, browsing = false, limit = 80;
    let workspaceRead = 0, chronicles = [], chronicleViewed = [];
    const onTop = () => byId('sheetPage')?.style.display === '';

    function node(tag, text, className) {
        const element = document.createElement(tag);
        if (text) element.textContent = text;
        if (className) element.className = className;
        return element;
    }

    function button(text, action, className = 'study-link') {
        const control = node('button', text, className);
        control.type = 'button';
        control.onclick = action;
        return control;
    }

    function preferenceKey() {
        return 'study-material-preferences:v1:' + JSON.stringify(currentUser?.uid ?? null);
    }

    function preferences() {
        try { return JSON.parse(root.localStorage.getItem(preferenceKey())) ?? {}; } catch { return {}; }
    }

    function subject(id, title) {
        return preferences()[id]?.subject || root.StudyProgressCore.vocabulary(title);
    }

    function savePreference() {
        if (!browserMaterial) return;
        const data = preferences(), id = browserMaterial;
        const subject = byId('materialSubject').value, category = byId('materialCategory').value.trim();
        data[id] = { subject, category };
        try { root.localStorage.setItem(preferenceKey(), JSON.stringify(data)); } catch {
            setText('workspaceSyncStatus', '教材分類を端末に保存できませんでした。');
        }
        render();
    }

    const day = () => root.StudyProgressCore.dayOf(Date.now());
    const direction = () => byId('dashboardDirection')?.value || 'frontToBack';
    const historyState = word => studyDirectionFor(word, 'frontToBack');
    const state = word => word.historyId ? historyState(word) : studyDirectionFor(word, direction());
    const wordsFor = id => contents.get(id)?.words ?? [];
    const normal = () => SHEETS.flatMap(sheet => wordsFor(sheet.materialId));

    function deckSummary(words) {
        const now = day();
        let learned = 0, retained = 0, due = 0, overdue = 0;
        for (const word of words) {
            const row = getWordProgress(word, word.historyId ? 'history_questions' : word.materialTitle);
            const learning = state(word);
            if (row?.total || learning?.memory || root.StudySRS.started(learning)) learned++;
            if (root.StudySRS.retained(learning, now)) retained++;
            if (root.StudySRS.due(learning, now)) {
                if (learning.nextDay < now) overdue++;
                else due++;
            }
        }
        return { learned, retained, due, overdue };
    }

    function row(sheet, summary, prefs) {
        const { title, materialId: id } = sheet;
        const key = id ?? title;
        let item = deckRows.get(key);
        if (!item) {
            const wrap = node('div', '', 'study-material-row');
            const main = button('', () => {}, 'sheet-button');
            const name = node('span'), counts = node('small', '', 'study-muted');
            const classification = node('small', '', 'study-muted');
            main.append(name, counts, classification);
            wrap.append(main);
            item = { wrap, main, name, counts, classification };
            if (id) {
                const select = button('＋', () => {
                    if (chosen.has(id)) chosen.delete(id);
                    else chosen.add(id);
                    drawSelection(select, id);
                    updateAcross();
                }, 'study-icon study-material-select');
                const browse = button('単語を見る', () => openWords(id));
                wrap.append(browse, select);
                Object.assign(item, { select, browse });
            }
            deckRows.set(key, item);
        }
        item.main.onclick = () => selectSheet(title);
        item.main.dataset.studyGenre = title;
        item.name.textContent = genreLabel(title);
        const info = id ? summary : title === 'history_questions' && lastHistoryRead ? deckSummary(history) : null;
        item.counts.textContent = info ? (id ? wordsFor(id).length : history.length) + '問 · 学習済み ' + info.learned + ' · 定着 ' + info.retained : '';
        if (id) {
            item.classification.textContent = [prefs[id]?.subject || root.StudyProgressCore.vocabulary(title),
                prefs[id]?.category].filter(Boolean).join(' · ');
            drawSelection(item.select, id);
            item.select.setAttribute('aria-label', title + ' を横断学習に追加');
            item.browse.setAttribute('aria-label', title + ' の単語を見る');
        }
        return item.wrap;
    }

    function drawSelection(control, id) {
        const selected = chosen.has(id);
        control.setAttribute('aria-pressed', String(selected));
        control.textContent = selected ? '✓' : '＋';
    }

    function updateAcross() {
        const across = byId('studyAcross');
        if (!across) return;
        across.hidden = !chosen.size;
        across.disabled = chosen.size < 2;
        across.textContent = chosen.size >= 2 ? `${chosen.size}教材で横断学習` : '横断学習する教材を選択（1件）';
    }

    function renderSessions() {
        const panel = byId('studyResume');
        if (!panel) return;
        const sessions = Object.values(workspaceState?.sessions ?? {}).sort((a, b) => b.updatedAt - a.updatedAt);
        panel.hidden = sessions.length === 0;
        byId('studyResumeRows').replaceChildren(...sessions.map(session => {
            const label = session.history ? '世界史一問一答' : (session.materials.length === 1
                ? root.studyMaterialTitle(session.materials[0]) ?? session.title : session.title);
            const group = node('div', '', 'study-material-row');
            group.append(node('span', `${label} · ${session.activity === 'memory' ? '暗記' : '演習'} · ${session.position} / ${session.questions.length}`),
                button('再開', () => resumeVocabulary(session.id)),
                button('終了', async () => {
                    const account = captureAccountContext();
                    await clearVocabularyCheckpoint({ id: session.id, ready: Promise.resolve(true), account });
                    if (isCurrentAccount(account)) renderSessions();
                }));
            return group;
        }));
    }

    function render() {
        if (!onTop()) return;
        const target = byId('sheetList');
        if (!target || !byId('studyMaterialSearch')) return;
        if (browsing) { renderWords(); return; }
        const now = day();
        const all = [...normal(), ...history];
        let due = 0, overdue = 0;
        for (const word of all) {
            const learning = state(word);
            if (root.StudySRS.due(learning, now)) {
                if (learning.nextDay < now) overdue++;
                else due++;
            }
        }
        byId('studyReviewCounts').textContent = `今日の復習 ${due}問 · 期限超過 ${overdue}問`;
        byId('studyStartToday').disabled = !due && !overdue;
        const query = normalize(byId('studyMaterialSearch').value);
        const category = byId('studySubjectFilter').value, sort = byId('studyMaterialSort').value, prefs = preferences();
        const rows = SHEETS.map(sheet => {
            const result = contents.get(sheet.materialId);
            return { sheet, count: result?.words.length ?? 0, summary: result && deckSummary(result.words) };
        }).filter(({ sheet }) => {
            const pref = prefs[sheet.materialId];
            const group = pref?.subject || root.StudyProgressCore.vocabulary(sheet.title);
            return (!category || group === category) && normalize([sheet.title, group, pref?.category].join(' ')).includes(query);
        });
        if (sort === 'name') rows.sort((a, b) => a.sheet.title.localeCompare(b.sheet.title, 'ja'));
        if (sort === 'count') rows.sort((a, b) => b.count - a.count);
        if (sort === 'due') rows.sort((a, b) => (b.summary?.due ?? 0) + (b.summary?.overdue ?? 0)
            - (a.summary?.due ?? 0) - (a.summary?.overdue ?? 0));
        const entries = rows.map(item => row(item.sheet, item.summary, prefs));
        if ((!category || category === '世界史') && normalize('世界史一問一答').includes(query)) entries.push(row({ title: 'history_questions' }, null, prefs));
        if ((!category || category === '世界史') && normalize('世界史の流れ').includes(query)) entries.push(row({ title: 'history_flow' }, null, prefs));
        if (!entries.length) entries.push(node('p', '条件に合う教材がありません。', 'study-muted'));
        if (target.children.length !== entries.length || entries.some((entry, index) => target.children[index] !== entry)) {
            target.replaceChildren(...entries);
        }
        updateAcross();
        renderSessions();
        renderPlan();
    }

    function planning() {
        const now = day();
        const words = [...normal(), ...history];
        const review = root.StudyProgressCore.reviewCounts(words.map(state), now);
        const viewed = new Set([...chronicleViewed, ...(root.StudyProgress?.chronicleViewed() ?? [])]);
        const available = chronicles.filter(row => root.StudyProgressCore.parseDay(row.date) <= now);
        const toRead = available.filter(row => !viewed.has(row.id));
        const todayLesson = available.filter(row => root.StudyProgressCore.parseDay(row.date) === now)
            .sort((a, b) => a.number - b.number)[0];
        return { ...review, available: words.length > 0, unread: toRead.length, viewed: available.length - toRead.length, todayLesson };
    }

    function renderPlan() {
        const target = byId('studyPlan');
        if (!target) return;
        const data = planning(), limits = loadReviewLimits();
        const goals = root.StudyProgress?.currentGoals() ?? [];
        const daily = goals.find(goal => goal.label === '1日');
        const goal = byId('studyTodayGoal');
        if (goal) goal.textContent = daily ? ` ／ 目標 ${daily.targetMinutes}分` : '';
        byId('studyOpenChronicle').textContent = data.todayLesson ? '今日の配信通史 · ' + data.todayLesson.title : '配信通史';
        const input = byId('studyPlanMinutes');
        let remaining = input.value === '' ? Infinity : Math.max(0, Math.floor(Number(input.value)));
        let reviewRoom = limits.reviewLimit;
        const rows = [];
        function questions(label, count, cap, perMinute) {
            const size = Math.min(count, cap, remaining * perMinute);
            if (size <= 0) return 0;
            remaining -= Math.ceil(size / perMinute);
            rows.push(node('li', `${label} ${size}問`));
            return size;
        }
        reviewRoom -= questions('期限超過の復習', data.overdue, reviewRoom, 3);
        reviewRoom -= questions('今日の復習', data.due, reviewRoom, 3);
        questions('未暗記・直近誤答の確認（期限到達と重複あり）', Math.max(data.learning, data.recentWrong), reviewRoom, 3);
        if (data.unread && remaining >= 10) {
            rows.push(node('li', `配信通史 1件（未閲覧 ${data.unread}件）`));
            remaining -= 10;
        }
        for (const subject of goals.filter(goal => !['1日', '1週間'].includes(goal.label) && goal.remainingMinutes)) {
            const minutes = Math.min(remaining, Math.ceil(subject.remainingMinutes));
            if (minutes <= 0) break;
            remaining -= minutes;
            rows.push(node('li', `${subject.label} ${minutes}分（今週の目標まで ${subject.remainingMinutes}分）`));
        }
        if (currentUser && data.available) {
            questions('新規学習の目安', Math.max(0, limits.newLimit - newlyStudiedOn(day())), limits.newLimit, 3);
        }
        target.replaceChildren(...(rows.length ? rows : [node('li', 'この条件で表示する候補がありません。')]));
        target.append(node('li', '時間の目安は問題3問／分・通史1件10分です。', 'study-muted'));
    }

    async function prepareCatalog() {
        const current = [...SHEETS];
        const key = current.map(sheet => sheet.materialId + ':' + sheet.title).join('\n');
        if (pending && catalogKey === key) return pending;
        const needs = current.filter(sheet => {
            const data = contents.get(sheet.materialId);
            return !data || data.title !== sheet.title || Date.now() - data.at > 300_000;
        });
        if (!needs.length) return;
        catalogKey = key;
        const run = (async () => {
            for (let cursor = 0; cursor < needs.length; cursor += 4) {
                await Promise.allSettled(needs.slice(cursor, cursor + 4).map(async sheet => {
                    const data = await readStudyMaterial(sheet.title);
                    if (SHEETS.some(current => current.materialId === sheet.materialId && current.title === sheet.title)) {
                        contents.set(sheet.materialId, { ...data, at: Date.now(), title: sheet.title });
                    }
                }));
            }
        })();
        pending = run;
        try { await run; } finally { if (pending === run) pending = null; }
    }

    async function refresh() {
        if (!onTop() || !byId('studyMaterialSearch')) return;
        render();
        const account = captureAccountContext(), request = ++workspaceRead;
        const today = root.StudyProgress?.todayTime?.().then(ms => {
            if (isCurrentAccount(account) && request === workspaceRead) {
                byId('studyTodayTime').textContent = '今日の学習 ' + root.StudyProgressCore.times(ms) + '分';
            }
        });
        const sessions = account.uid && studyWorkspace?.account(account.uid).then(snapshot => {
            if (isCurrentAccount(account) && request === workspaceRead) {
                adoptWorkspace(snapshot);
                chronicles = snapshot?.chronicles ?? [];
                chronicleViewed = snapshot?.chronicleViewed ?? [];
            }
        });
        const delivered = sessions && sessions.then(() => syncChronicleSheet(account)).then(snapshot => {
            if (snapshot && isCurrentAccount(account) && request === workspaceRead) {
                chronicles = snapshot.chronicles ?? [];
                chronicleViewed = snapshot.chronicleViewed ?? [];
            }
        });
        if (!historyRequest && Date.now() - lastHistoryRead > 300_000) {
            historyRequest = root.loadHistoryQuestions?.().then(questions => {
                history = questions.map(question => ({ ...historyProgressWord(question), question }));
                lastHistoryRead = Date.now();
            }).finally(() => { historyRequest = undefined; });
        }
        const qa = historyRequest;
        await Promise.allSettled([today, sessions, delivered, qa, prepareCatalog()]);
        if (isCurrentAccount(account)) render();
    }

    async function loadSelected() {
        const account = captureAccountContext(), page = pageGeneration;
        const materials = SHEETS.filter(sheet => chosen.has(sheet.materialId));
        if (materials.length < 2) return;
        try {
            const sets = await Promise.all(materials.map(sheet => readStudyMaterial(sheet.title)));
            if (!isCurrentAccount(account) || page !== pageGeneration) return;
            for (const data of sets) await migrateMaterialProgress(data.words, account);
            await loadChoiceDictionary();
            if (!isCurrentAccount(account) || page !== pageGeneration) return;
            const words = sets.flatMap(data => data.words);
            if (!words.length) { setText('workspaceSyncStatus', '選択した教材に有効な問題がありません。'); return; }
            selectedSheet = '複数教材';
            vocabularyScope = materials.map(sheet => sheet.materialId).sort().join('|');
            selectedGenreWords = studyWords = words;
            studyChoicePool = [];
            showMaterialIssues(sets.flatMap(data => data.issues), words, sets.flatMap(data => data.conflicts ?? []));
            updateSelectedSheetName();
            showPage('settingsPage');
        } catch { if (isCurrentAccount(account) && page === pageGeneration) setText('workspaceSyncStatus', '選択した教材を読み込めませんでした。'); }
    }

    async function todayReview() {
        const account = captureAccountContext(), page = pageGeneration;
        const review = selectSpacedReview([...normal(), ...history], direction(), true);
        if (!review.length) return;
        if (review[0].historyId) {
            selectedSheet = 'history_questions';
            const questions = review.filter(word => word.historyId).map(word => word.question);
            await root.startHistoryQuiz({ questions, count: questions.length, order: 'registered' });
            return;
        }
        if (!currentUser) return;
        await loadChoiceDictionary();
        if (!isCurrentAccount(account) || page !== pageGeneration) return;
        const words = review.filter(word => word.materialId);
        const materialIds = new Set(words.map(word => word.materialId));
        selectedGenreWords = studyChoicePool = normal().filter(word => materialIds.has(word.materialId));
        selectedSheet = materialIds.size === 1 ? words[0].materialTitle : '今日の復習';
        vocabularyScope = materialIds.size === 1 ? null : [...materialIds].sort().join('|');
        studySettings = { ...defaultStudySettings, format: direction(), mode: 'due' };
        launchVocabularySession(words);
    }

    async function openWords(id) {
        browsing = true;
        browserMaterial = id;
        limit = 80;
        byId('studyTopPanel').hidden = true;
        byId('materialBrowser').hidden = false;
        byId('materialWordSearch').value = '';
        byId('materialClassification').hidden = !id;
        const pref = preferences()[id];
        byId('materialSubject').value = pref?.subject || '';
        byId('materialCategory').value = pref?.category || '';
        byId('materialBrowserTitle').textContent = root.studyMaterialTitle(id) ?? '単語・熟語';
        renderWords();
        await prepareCatalog();
        if (onTop() && browsing && browserMaterial === id) renderWords();
    }

    function renderWords() {
        const query = normalize(byId('materialWordSearch').value);
        const list = (browserMaterial ? wordsFor(browserMaterial) : normal()).filter(word =>
            normalize(word.front + ' ' + word.back).includes(query));
        const rows = list.slice(0, limit).map(word => {
            const row = node('li', '', 'study-material-row');
            const entry = node('div');
            entry.append(node('strong', word.front), node('p', word.back), node('small', word.materialTitle, 'study-muted'));
            const saved = Boolean(getWordProgress(word)?.bookmarked);
            const bookmark = button(saved ? '★' : '☆', async () => {
                await toggleStudyBookmark(word);
                if (browsing) renderWords();
            }, 'study-icon');
            bookmark.setAttribute('aria-pressed', String(saved));
            bookmark.setAttribute('aria-label', word.front + ' のブックマーク');
            bookmark.disabled = !currentUser || currentUser.isAnonymous;
            row.append(entry, bookmark);
            return row;
        });
        byId('materialWordList').replaceChildren(...rows);
        byId('materialWordCount').textContent = `${list.length}件`;
        byId('materialWordsMore').hidden = limit >= list.length;
    }

    function closeWords() {
        browsing = false;
        byId('materialBrowser').hidden = true;
        byId('studyTopPanel').hidden = false;
        render();
    }

    function accountChanged() {
        workspaceRead++;
        chosen.clear();
        browserMaterial = null;
        chronicles = [];
        chronicleViewed = [];
        setText('studyTodayTime', '今日の学習 —');
        setText('workspaceSyncStatus', '');
        if (browsing) closeWords();
    }

    document.addEventListener('DOMContentLoaded', () => {
        for (const id of ['studyMaterialSearch', 'studySubjectFilter', 'studyMaterialSort', 'dashboardDirection']) {
            byId(id)?.addEventListener(id === 'studyMaterialSearch' ? 'input' : 'change', render);
        }
        byId('studyAcross')?.addEventListener('click', loadSelected);
        byId('studyStartToday')?.addEventListener('click', todayReview);
        byId('studyOpenChronicle')?.addEventListener('click', () => root.openStudyChronicle?.());
        byId('studyLogExternal')?.addEventListener('click', () => root.StudyProgress?.openExternal());
        byId('studyPlanMinutes')?.addEventListener('input', renderPlan);
        byId('studyBrowseAll')?.addEventListener('click', () => openWords(null));
        byId('studyRefreshMaterials')?.addEventListener('click', () => {
            contents.clear();
            materialContent.clear();
            lastHistoryRead = 0;
            void loadSheets();
        });
        byId('materialBrowserBack')?.addEventListener('click', closeWords);
        byId('materialWordSearch')?.addEventListener('input', () => { limit = 80; renderWords(); });
        byId('materialWordsMore')?.addEventListener('click', () => { limit += 80; renderWords(); });
        byId('materialSubject')?.addEventListener('change', savePreference);
        byId('materialCategory')?.addEventListener('change', savePreference);
    });

    root.StudyDashboard = { refresh, render, subject, accountChanged, planning };
})(window);
