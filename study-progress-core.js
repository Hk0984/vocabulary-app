(function (root) {
    'use strict';

    const DAY = 864e5;
    const JST = 9 * 36e5;
    const IDLE = 90_000;
    const CAPTURE_INTERVAL = 10_000;
    const MAX_SAMPLE_GAP = 3 * CAPTURE_INTERVAL;
    const subjects = ['英語', '数学', '国語', '世界史', '理科', 'その他'];
    const counts = ['offered', 'answered', 'correct', 'originals', 'slotOffered', 'slots', 'slotCorrect'];
    const metrics = ['activeMs', ...counts];
    const kinds = { quiz: '問題', memory: '暗記', long: '穴埋めパターン', reading: '通史', manual: '外部学習の問題' };
    const dayOf = time => Math.floor((time + JST) / DAY);
    const dateOf = day => new Date(day * DAY).toISOString().slice(0, 10);
    const startOf = day => day * DAY - JST;
    const monday = day => day - ((day + 3) % 7 + 7) % 7;
    const month = day => Math.floor(Date.parse(dateOf(day).slice(0, 7) + '-01T00:00:00Z') / DAY);

    function parseDay(value) {
        if (!/^\d{4}-\d\d-\d\d$/.test(value)) return null;
        const day = Date.parse(value + 'T00:00:00Z') / DAY;
        return day >= 10957 && day <= 84005 && dateOf(day) === value ? day : null;
    }

    function label(value, limit = 80) {
        return String(value ?? '').trim().slice(0, limit);
    }

    function id() {
        return [...crypto.getRandomValues(new Uint8Array(16))]
            .map(value => value.toString(16).padStart(2, '0')).join('');
    }

    const empty = () => Object.fromEntries(metrics.map(key => [key, 0]));
    const accuracy = (correct, answered) => answered ? Math.round(correct / answered * 100) : null;
    const times = ms => Math.round(ms / 60_000 * 10) / 10;
    const vocabulary = genre => /^英/.test(genre) ? '英語' : /古文|漢文|現代文|国語/.test(genre) ? '国語' : 'その他';

    // Flat [start, end, ...] pairs work in Firestore (nested arrays do not).
    function extend(spans, start, end) {
        if (end <= start) return;
        if (spans.at(-1) === start) spans[spans.length - 1] = end;
        else spans.push(start, end);
    }

    function usageRecorder({ wall = Date.now, monotonic = () => performance.now(), checkpoint, seal }) {
        let cursor, at, touched, row;
        function flush() {
            if (row) seal(row);
            row = undefined;
        }
        function sample() {
            const now = Math.floor(monotonic()), time = wall(), gap = now - cursor;
            if (gap >= 0 && gap <= MAX_SAMPLE_GAP && Math.abs(time - at - gap) <= CAPTURE_INTERVAL) {
                const awakeUntil = at + touched + IDLE - cursor;
                const end = time;
                while (at < end) {
                    const day = dayOf(at);
                    const stop = Math.min(end, startOf(day + 1));
                    row ??= { id: id(), day, spans: [], awake: [] };
                    extend(row.spans, at, stop);
                    extend(row.awake, at, Math.min(stop, awakeUntil));
                    at = stop;
                    if (dayOf(stop) !== day || stop - row.spans[0] >= 300_000 || row.awake.length >= 1900) flush();
                }
            } else flush();
            at = time;
            cursor = now;
        }
        function tick() {
            if (cursor === undefined) return;
            sample();
            if (row) checkpoint(row);
        }
        function foreground(visible) {
            if (visible === (cursor !== undefined)) return;
            if (visible) {
                touched = cursor = Math.floor(monotonic());
                at = wall();
            } else {
                tick();
                flush();
                cursor = undefined;
            }
        }
        return { foreground, tick, interact() {
            if (cursor !== undefined) { sample(); touched = cursor; }
        } };
    }

    function intervals(rows, field, day) {
        const list = [];
        for (const row of rows) {
            const spans = row[field];
            if (row.day !== day || !Array.isArray(spans)) continue;
            for (let i = 0; i + 1 < spans.length; i += 2) {
                const start = spans[i], end = spans[i + 1];
                if (Number.isSafeInteger(start) && Number.isSafeInteger(end) &&
                    start >= startOf(day) && end <= startOf(day + 1) && start < end) list.push({ start, end, row });
            }
        }
        return list.sort((a, b) => a.start - b.start || String(a.row.id).localeCompare(String(b.row.id)));
    }

    // Attribute concurrent seconds once to the interval starting first. Never discard scores.
    function union(list, credit) {
        let until = 0, total = 0;
        for (const { start, end, row } of list) {
            const elapsed = Math.max(0, end - Math.max(start, until));
            if (credit) credit(row, elapsed);
            total += elapsed;
            until = Math.max(until, end);
        }
        return total;
    }

    function usageTotal(rows, day) {
        const total = union(intervals(rows, 'spans', day));
        if (!total) return null;
        return { total, idle: Math.max(0, total - union(intervals(rows, 'awake', day))) };
    }

    function credited(records) {
        const days = new Map();
        const result = records.map(row => {
            if (!counted(row) || !Array.isArray(row.spans)) return row;
            if (!days.has(row.day)) days.set(row.day, []);
            const copy = { ...row, activeMs: 0 };
            days.get(row.day).push(copy);
            return copy;
        });
        for (const [day, rows] of days) {
            const list = intervals(rows, 'spans', day);
            const occupied = [];
            union(list.filter(item => item.row.source === 'app'), (row, ms) => { row.activeMs += ms; });
            for (const { start, end, row } of list) {
                if (row.source !== 'app') continue;
                const last = occupied.at(-1);
                if (last && last.end >= start) last.end = Math.max(last.end, end);
                else occupied.push({ start, end });
            }
            // App time has priority. Subtract it only once even if multiple devices overlap.
            let until = 0, index = 0;
            for (const { start, end, row } of list) {
                if (row.source !== 'manual' || end <= until) continue;
                const from = Math.max(start, until);
                let ms = end - from;
                while (occupied[index]?.end <= from) index++;
                for (let i = index; i < occupied.length && occupied[i].start < end; i++) {
                    ms -= Math.min(end, occupied[i].end) - Math.max(from, occupied[i].start);
                }
                row.activeMs += ms;
                until = end;
            }
        }
        return result;
    }

    function recorder({ wall = Date.now, monotonic = () => performance.now(), newId = id, checkpoint = () => {} } = {}) {
        let run, current, cursor, wallAt, touched, active;
        const groups = new Map();
        const seen = new Set();

        function bucket(meta, day, at) {
            const key = JSON.stringify([day, meta.subject, meta.materialId ?? meta.material, meta.materialId ?? meta.genre, meta.unit, meta.kind, meta.format]);
            if (!groups.has(key)) groups.set(key, { id: newId(), day, source: 'app', ...empty(), ...meta, sessionId: run.id,
                startedAt: at, endedAt: at });
            return groups.get(key);
        }

        const useful = row => row.activeMs > 0 || row.offered > 0;
        const snapshot = () => [...groups.values()].filter(useful).map(row => ({ ...row }));
        function sample() {
            if (!run) return;
            const now = Math.floor(monotonic());
            const wallNow = wall();
            const gap = now - cursor;
            // A missed heartbeat or a wall/monotonic clock jump cannot identify foreground study.
            const continuous = gap >= 0 && gap <= MAX_SAMPLE_GAP && Math.abs(wallNow - wallAt - gap) <= CAPTURE_INTERVAL;
            let remaining = active && current && continuous ? Math.max(0, Math.min(now, touched + IDLE) - cursor) : 0;
            let at = wallAt;
            while (remaining > 0) {
                const day = dayOf(at);
                const elapsed = Math.min(remaining, startOf(day + 1) - at);
                const row = bucket(current.meta, day, at);
                extend(row.spans ??= [], at, at + elapsed);
                row.activeMs += elapsed;
                at += elapsed;
                row.endedAt = Math.max(at, row.endedAt);
                remaining -= elapsed;
            }
            cursor = now;
            wallAt = wallNow;
        }

        function keep() {
            if (run) checkpoint(run.id, snapshot());
        }

        function finish() {
            if (!run) return [];
            sample();
            const rows = snapshot();
            run = current = undefined;
            groups.clear();
            seen.clear();
            return rows;
        }

        function start(channel) {
            const previous = finish();
            run = { channel, id: newId() };
            return previous;
        }

        function present(meta, { blanks = 0, original = '' } = {}, foreground = true) {
            if (!run) return;
            sample();
            const at = wall();
            const row = bucket(meta, dayOf(at), at);
            row.offered++;
            row.slotOffered += blanks;
            const key = row.day + ':' + meta.kind + ':' + original;
            if (original && !seen.has(key)) {
                row.originals++;
                seen.add(key);
            }
            current = { row, meta, blanks, graded: false };
            active = foreground;
            touched = cursor = Math.floor(monotonic());
            wallAt = at;
            keep();
        }

        function grade(correct, slots = 0, slotCorrect = 0) {
            if (!current || current.graded || current.blanks !== slots) return;
            sample();
            const { row } = current;
            current.graded = true;
            if (row.kind === 'memory') {
                row.confirmed = (row.confirmed ?? 0) + 1;
            } else {
                row.answered++;
                row.correct += Number(Boolean(correct));
                row.slots += slots;
                row.slotCorrect += slotCorrect;
            }
            row.endedAt = Math.max(wall(), row.endedAt);
            keep();
        }

        function foreground(visible) {
            if (!run || active === visible) return;
            sample();
            active = visible;
            touched = cursor;
            keep();
        }

        function pause() {
            foreground(false);
            current = undefined;
        }

        function interact() {
            if (!active || !current) return;
            sample();
            touched = cursor;
        }

        return { start, present, grade, foreground, pause, interact, finish, tick() { sample(); keep(); },
            channel: () => run?.channel, runId: () => run?.id };
    }

    function ranges(today) {
        return { today: [today, today], week: [monday(today), today], month: [month(today), today] };
    }

    const counted = row => !row.deleted && row.format !== '学校通常授業（集計外）';

    function summarize(records, from, to, step = 'day') {
        const inRange = credited(records.filter(row => counted(row) && row.day >= from && row.day <= to));
        const total = { app: 0, manual: 0, activeMs: 0 };
        const bySubject = new Map(), byMaterial = new Map(), byGenre = new Map(), byKind = new Map(), series = new Map();
        const period = step === 'week' ? monday : step === 'month' ? month : day => day;

        function add(group, key, row) {
            const aggregate = group.get(key) ?? { activeMs: 0, kinds: {} };
            aggregate.activeMs += row.activeMs;
            const values = aggregate.kinds[row.kind] ??= { ...empty() };
            for (const metric of metrics) values[metric] += row[metric];
            if (row.kind === 'memory') values.confirmed = (values.confirmed ?? 0) + (row.confirmed ?? 0);
            group.set(key, aggregate);
        }

        for (let day = from; day <= to; day++) {
            const key = period(day);
            if (!series.has(key)) series.set(key, { activeMs: 0, kinds: {} });
        }
        const delivered = row => row.kind === 'reading' && row.format === root.StudyChronicle?.format;
        const materialId = row => row.materialId ?? (delivered(row) ? row.genre :
            row.source === 'app' && row.kind === 'quiz' ? root.studyLegacyMaterialId?.(row.material) : null);
        const materialNames = new Map();
        for (const row of inRange) {
            const id = materialId(row);
            if (id) {
                const named = materialNames.get(id);
                if (!named || row.day >= named.day) materialNames.set(id, row);
            }
        }
        for (const row of inRange) {
            total[row.source] += row.activeMs;
            total.activeMs += row.activeMs;
            add(bySubject, row.subject, row);
            const id = materialId(row);
            add(byMaterial, id ?? row.material, row);
            const genre = row.unit ? row.genre + '／' + row.unit : row.genre;
            add(byGenre, delivered(row) ? '配信通史／' + row.unit : id ?? genre, row);
            add(byKind, kinds[row.kind], row);
            add(series, period(row.day), row);
        }
        const groups = map => [...map].map(([key, value]) => [
            root.studyMaterialTitle?.(key) ?? materialNames.get(key)?.material ?? key, value
        ]).sort((a, b) => b[1].activeMs - a[1].activeMs || String(a[0]).localeCompare(String(b[0]), 'ja'));
        return { from: dateOf(from), to: dateOf(to), step, total: { app: total.app, manual: total.manual, activeMs: total.activeMs },
            subjects: groups(bySubject), materials: groups(byMaterial), genres: groups(byGenre), outcomes: groups(byKind),
            series: [...series].map(([day, value]) => [dateOf(day), value]), records: inRange };
    }

    function goalProgress(goal, actualMs, multiplier = 1) {
        const targetMs = goal.minutes * multiplier * 60_000;
        const targetMinutes = times(targetMs);
        const actual = times(actualMs);
        return { label: goal.name || (goal.scope === 'daily' ? '1日' : '1週間'), targetMinutes, actualMinutes: actual,
            remainingMinutes: Math.ceil(Math.max(0, targetMs - actualMs) / 6000) / 10,
            rate: targetMs ? Math.floor(actualMs / targetMs * 100 + Number.EPSILON) : null };
    }

    function reviewCounts(items, now) {
        const counts = { overdue: 0, due: 0, learning: 0, recentWrong: 0, priorWrong: 0, recentLearning: 0, priorLearning: 0 };
        for (const state of items) {
            if (!state) continue;
            if (Number.isInteger(state.nextDay) && state.nextDay < now) counts.overdue++;
            if (state.nextDay === now) counts.due++;
            if (state.memory === 'learning' && (state.assessedAt ?? -Infinity) >= (state.lastExerciseAt ?? -Infinity)) {
                counts.learning++;
                if (state.assessedAt && dayOf(state.assessedAt) >= now - 6) counts.recentLearning++;
                else if (state.assessedAt && dayOf(state.assessedAt) >= now - 13) counts.priorLearning++;
            }
            if (state.lastCorrect === false && state.lastExerciseAt) {
                if (dayOf(state.lastExerciseAt) >= now - 6) counts.recentWrong++;
                else if (dayOf(state.lastExerciseAt) >= now - 13) counts.priorWrong++;
            }
        }
        return counts;
    }

    function observations(records, day, goals, plan = {}) {
        const findings = goals.filter(goal => goal.remainingMinutes > 0)
            .map(goal => `${goal.label}の目標に対して残り ${goal.remainingMinutes} 分（目標 ${goal.targetMinutes} 分）`);
        const recent = summarize(records, day - 6, day);
        const previous = summarize(records, day - 13, day - 7);
        if (recent.total.activeMs || previous.total.activeMs) findings.push(
            `学習時間（直近7日／その前の7日） ${times(recent.total.activeMs)}分／${times(previous.total.activeMs)}分`);
        const leading = recent.subjects[0];
        if (recent.subjects.length > 1 && recent.total.activeMs >= 60 * 60000 && leading[1].activeMs / recent.total.activeMs >= 0.6) {
            findings.push(`直近7日で ${leading[0]} が ${Math.round(100 * leading[1].activeMs / recent.total.activeMs)}%（記録60分以上・60%以上）`);
        }
        for (const [name, data] of recent.materials) {
            const after = data.kinds.quiz, before = previous.materials.find(([label]) => label === name)?.[1].kinds.quiz;
            if (after?.answered >= 20 && before?.answered >= 20 && data.activeMs >= 30 * 60000 &&
                after.correct / after.answered < 0.8 && after.correct / after.answered - before.correct / before.answered < 0.05) {
                findings.push(`${name}：各7日20解答以上・直近30分以上で、正答率 ${accuracy(before.correct, before.answered)}%→${accuracy(after.correct, after.answered)}%（80%未満・改善5ポイント未満）`);
            }
        }
        if (plan.overdue) findings.push(`選択方向の期限超過 ${plan.overdue}問`);
        if (plan.learning || plan.recentWrong) findings.push(`選択方向の未暗記 ${plan.learning ?? 0}問・直近7日の最新誤答 ${plan.recentWrong ?? 0}問（重複あり）`);
        if (plan.recentWrong > plan.priorWrong || plan.recentLearning > plan.priorLearning) findings.push(
            `現在も誤答・未暗記の問題数（直近7日／その前の7日に最後に記録） 誤答 ${plan.recentWrong}／${plan.priorWrong}、未暗記 ${plan.recentLearning}／${plan.priorLearning}。各問題の最新状態を集計。`);
        if (plan.unread) findings.push(`端末にある配信通史の未閲覧 ${plan.unread}件`);
        if (!recent.records.length) findings.push('直近7日の記録がありません。未学習と未記録は区別できません。');
        return findings;
    }

    // Keep the existing whole-minute convention without claiming paused time.
    function timerSpans(spans, remaining) {
        const result = [];
        for (let i = 0; i + 1 < (spans?.length ?? 0) && remaining > 0; i += 2) {
            const duration = Math.min(remaining, spans[i + 1] - spans[i]);
            if (duration <= 0) continue;
            extend(result, spans[i], spans[i] + duration);
            remaining -= duration;
        }
        return remaining ? undefined : result;
    }

    const elapsed = (timer, now) => timer.ms + (timer.started === null ? 0 : Math.max(0, now - timer.started));
    const timerNote = /^\[計測 (\d{13})–(\d{13})\]\n/;
    const manualNote = /^\[開始 (\d{13})–(\d{13})\]\n/;
    function recordedInterval(row) {
        if (row.source === 'app' && row.startedAt < row.endedAt) return [row.startedAt, row.endedAt];
        const stamp = (row.note ?? '').match(timerNote) ?? (row.note ?? '').match(manualNote);
        return stamp ? stamp.slice(1).map(Number) : null;
    }
    function overlap(records, interval, editedId) {
        return Boolean(interval && records.some(row => {
            if (row.deleted || row.id === editedId) return false;
            const other = recordedInterval(row);
            return other && interval[0] < other[1] && other[0] < interval[1];
        }));
    }

    const localTime = time => Number.isFinite(time) ? new Date(time + JST).toISOString().replace('T', ' ').slice(0, 19) : '';
    const formatAccuracy = (correct, answered) => accuracy(correct, answered) === null ? '—' : accuracy(correct, answered) + '%';

    function outcomeText(kind, row) {
        if (kind === 'memory') return '暗記 表示 ' + row.offered + '問／確認 ' + (row.confirmed ?? 0) + '問';
        if (kind === 'reading') return `閲覧 ${row.offered}題`;
        if (kind === 'long') return `原文 ${row.originals}件・パターン 出題 ${row.offered}／解答 ${row.answered}／完答 ${row.correct}（${formatAccuracy(row.correct, row.answered)}）、空欄 出題 ${row.slotOffered}／解答 ${row.slots}／正答 ${row.slotCorrect}（${formatAccuracy(row.slotCorrect, row.slots)}）`;
        if (kind === 'manual' && !row.offered) return '成績の入力なし';
        return `${kinds[kind]} 出題 ${row.offered}問／解答 ${row.answered}問／正答 ${row.correct}問（${formatAccuracy(row.correct, row.answered)}）`;
    }

    function exportReport(report, goals, format) {
        const { records, ...summary } = report;
        const percentages = row => ({ accuracy: accuracy(row.correct, row.answered), slotAccuracy: accuracy(row.slotCorrect, row.slots) });
        if (format === 'json') {
            for (const axis of ['subjects', 'materials', 'genres', 'outcomes', 'series']) {
                summary[axis] = summary[axis].map(([name, row]) => [name, { ...row, minutes: times(row.activeMs),
                    kinds: Object.fromEntries(Object.entries(row.kinds).map(([kind, data]) => [kind, { ...data, ...percentages(data) }])) }]);
            }
            const contents = records.map(({ mutation, revision, id, spans, ...row }) => ({ ...row, date: dateOf(row.day),
                minutes: times(row.activeMs), ...percentages(row) }));
            return JSON.stringify({ timezone: 'Asia/Tokyo', ...summary, goals, records: contents }, null, 2);
        }
        if (format === 'text') {
            const safe = value => String(value).replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '[省略]')
                .replace(/\b[A-Za-z0-9_-]{24,}\b/g, '[省略]').replace(/(?:\+81[- ]?|0)\d{1,4}[- ]?\d{1,4}[- ]?\d{3,4}/g, '[省略]');
            const groups = entries => entries.map(([name, row]) => {
                const scores = Object.entries(row.kinds).filter(([kind, data]) => kind !== 'reading' && (data.answered || data.confirmed))
                    .map(([kind, data]) => outcomeText(kind, data));
                return `- ${safe(name)} ${times(row.activeMs)}分` + (scores.length ? `（${scores.join('／')}）` : '');
            });
            return [`学習記録 ${report.from}〜${report.to}（日本時間）`,
                ...(summary.coverage ? [summary.coverage] : []),
                `合計 ${times(report.total.activeMs)}分（アプリ内 ${times(report.total.app)}分・外部 ${times(report.total.manual)}分）`,
                '科目別', ...groups(report.subjects), '教材別', ...groups(report.materials), '成績',
                ...report.outcomes.flatMap(([, row]) => Object.entries(row.kinds).map(([kind, score]) => '- ' + outcomeText(kind, score))),
                '目標', ...goals.map(goal => `- ${safe(goal.label)} ${goal.actualMinutes}/${goal.targetMinutes}分（${goal.rate}%、残り${goal.remainingMinutes}分）`),
                ...(report.planning ?? []).map(safe)].join('\n');
        }
        const lines = [['種別', '日付・項目', '科目', '教材', 'ジャンル', '単元', '形式', '分', '出題・閲覧', '解答', '正答・完答',
            '正答率%', '原文数', '空欄出題', '空欄解答', '空欄正答', '空欄正答率%', '開始JST', '終了JST', 'セッションID', 'メモ', '目標分', '残り分', '達成率%', '暗記確認']];
        const confirmationColumn = lines[0].indexOf('暗記確認');
        const stats = (kind, row) => kind === 'memory' ? [row.offered] : kind === 'reading' ? [row.offered, '', '', '', row.originals] :
            [row.offered, row.answered, row.correct, accuracy(row.correct, row.answered),
                ...(kind === 'long' ? [row.originals, row.slotOffered, row.slots, row.slotCorrect, accuracy(row.slotCorrect, row.slots)] : [])];
        const rangeLabel = report.from + '〜' + report.to;
        lines.push(['合計', rangeLabel, '', '', '', '', '', times(report.total.activeMs)],
            ['アプリ内', rangeLabel, '', '', '', '', '', times(report.total.app)],
            ['外部', rangeLabel, '', '', '', '', '', times(report.total.manual)]);
        if (summary.coverage) lines.push(['取得状況', summary.coverage]);
        for (const [group, rows] of [['科目', report.subjects], ['教材', report.materials], ['ジャンル・単元', report.genres], ['期間', report.series]]) {
            for (const [name, value] of rows) {
                lines.push([group, name, '', '', '', '', '', times(value.activeMs)]);
                for (const [kind, row] of Object.entries(value.kinds)) {
                    if (kind === 'manual' && !row.offered) continue;
                    const line = [group + '成績', name, '', '', '', '', kinds[kind], times(row.activeMs), ...stats(kind, row)];
                    if (kind === 'memory') line[confirmationColumn] = row.confirmed ?? 0;
                    lines.push(line);
                }
            }
        }
        for (const goal of goals) {
            lines.push(['目標', goal.label, '', '', '', '', '', goal.actualMinutes, ...Array(13).fill(''),
                goal.targetMinutes, goal.remainingMinutes, goal.rate]);
        }
        for (const row of records) {
            const values = row.kind === 'manual' && !row.offered ? [] : stats(row.kind, row);
            lines.push([row.source === 'app' ? 'アプリ内記録' : '外部記録', dateOf(row.day), row.subject, row.material, row.genre, row.unit,
                row.format, times(row.activeMs), ...Array.from({ length: 9 }, (_, i) => values[i] ?? ''),
                localTime(row.startedAt), localTime(row.endedAt), row.sessionId, row.note, '', '', '',
                row.kind === 'memory' ? (row.confirmed ?? 0) : '']);
        }
        const cell = value => {
            let string = String(value ?? '');
            if (typeof value === 'string' && /^[\s\uFEFF]*[=+\-@]/u.test(string)) string = "'" + string;
            return '"' + string.replace(/"/g, '""') + '"';
        };
        return '\uFEFF' + lines.map(row => Array.from({ length: lines[0].length }, (_, index) => cell(row[index])).join(',')).join('\r\n') + '\r\n';
    }

    root.StudyProgressCore = { DAY, IDLE, CAPTURE_INTERVAL, subjects, kinds, dayOf, dateOf, startOf, monday, month, parseDay, label, id, empty,
        times, vocabulary, usageRecorder, usageTotal, counted, credited, recorder, ranges, summarize, goalProgress, formatAccuracy, outcomeText, exportReport,
        reviewCounts, observations, timerSpans, elapsed, timerNote, manualNote, recordedInterval, overlap };
})(globalThis);
