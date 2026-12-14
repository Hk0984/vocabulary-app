(function (root) {
    'use strict';

    const core = () => root.StudyProgressCore;
    const format = '配信通史';
    const key = id => '通史:' + id;
    const token = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
    const classification = /^[a-z][a-z0-9_.-]{0,39}$/;
    const sheetTitle = 'chronicle_public';
    const sheetHeaders = ['id', 'lesson_json'];
    const fail = field => { throw new Error('通史教材の「' + field + '」を確認してください。'); };

    function text(value, limit, field) {
        if (typeof value !== 'string' || !value.trim() || value.length > limit) fail(field);
        return value.replace(/\r\n?/g, '\n').trim().normalize('NFC');
    }

    function ids(value, field) {
        if (value === undefined) return [];
        if (!Array.isArray(value) || value.length > 16 || value.some(id => typeof id !== 'string' || !token.test(id))) fail(field);
        return [...new Set(value)].sort();
    }

    function validate(row) {
        if (!row || typeof row.id !== 'string' || !token.test(row.id)) fail('固定ID');
        if (core().parseDay(row.date) === null) fail('配信日');
        if (!Number.isSafeInteger(row.number) || row.number < 1) fail('連番');
        if (row.subject !== '世界史') fail('科目');
        if (!Array.isArray(row.sources) || !row.sources.length || row.sources.length > 12) fail('出典');
        if (row.unitId !== undefined && (typeof row.unitId !== 'string' || !token.test(row.unitId))) fail('既存単元ID');
        const qa = ids(row.qa, '一問一答ID');
        const context = row.historyContext;
        if ((qa.length || context !== undefined) && (!context || typeof context.period !== 'string' ||
            typeof context.area !== 'string' || !classification.test(context.period) || !classification.test(context.area) ||
            [context.period, context.area].includes('unclassified'))) fail('関連問題の時代・地域コード');
        return {
            id: row.id, date: row.date, number: row.number, subject: row.subject,
            period: text(row.period, 40, '時代'), region: text(row.region, 40, '地域'),
            unit: text(row.unit, 40, '単元'), title: text(row.title, 80, 'タイトル'),
            body: text(row.body, 24000, '本文'), sources: row.sources.map(source => text(source, 500, '出典')),
            ...(row.unitId === undefined ? {} : { unitId: row.unitId }),
            qa, ...(context ? { historyContext: { period: context.period, area: context.area } } : {}),
            flow: ids(row.flow, '世界史の流れID')
        };
    }

    function parse(input) {
        if (typeof input !== 'string' || input.length > 512000) fail('入力サイズ');
        let data;
        try { data = JSON.parse(input.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i, '$1')); }
        catch (_) { fail('JSON形式'); }
        const rows = Array.isArray(data) ? data : [data];
        if (!rows.length || rows.length > 50) fail('教材数');
        return rows.map(validate);
    }

    function merge(existing, incoming) {
        const byId = new Map(existing.map(row => [row.id, row]));
        let added = 0;
        for (const row of incoming) {
            const old = byId.get(row.id);
            if (old && JSON.stringify(old) !== JSON.stringify(row)) fail('既に別の内容で登録されている固定ID ' + row.id);
            if (!old) { byId.set(row.id, row); added++; }
        }
        return { rows: [...byId.values()], added };
    }

    function list(rows, viewed, { day, status = 'all', query = '', order = 'date' } = {}) {
        const normalized = value => value.normalize('NFKC').toLowerCase();
        const terms = normalized(query).trim().split(/\s+/);
        return rows.filter(row => {
            if (status === 'today' && core().parseDay(row.date) !== day) return false;
            if (status === 'unread' && viewed.has(row.id)) return false;
            if (status === 'read' && !viewed.has(row.id)) return false;
            const label = normalized([row.title, row.period, row.region, row.unit].join(' '));
            return terms.every(term => label.includes(term));
        }).sort((a, b) => order === 'number' ? a.number - b.number || a.date.localeCompare(b.date) :
            b.date.localeCompare(a.date) || b.number - a.number);
    }

    function sheetSource(value) {
        let url;
        try { url = new URL(value.trim()); } catch (_) { fail('配信用Google SheetsのURL'); }
        const id = /^\/spreadsheets\/d\/([A-Za-z0-9_-]+)\/edit\/?$/.exec(url.pathname)?.[1];
        const idValues = [url.searchParams.get('gid'), new URLSearchParams(url.hash.slice(1)).get('gid')].filter(x => x !== null);
        if (url.origin !== 'https://docs.google.com' || url.username || url.password || !id ||
            !idValues.length || !idValues.every(x => /^\d+$/.test(x) && x === idValues[0]) ||
            !Number.isSafeInteger(Number(idValues[0]))) fail('配信用Google SheetsのURLとgid');
        return { id, gid: Number(idValues[0]) };
    }

    function sheetRows(response, source) {
        const sheet = response?.sheets?.[0], props = sheet?.properties;
        if (response?.sheets?.length !== 1 || props?.sheetId !== source.gid || props.title !== sheetTitle ||
            props.hidden || props.sheetType !== 'GRID') fail('配信用シートの名前とgid');
        const raw = sheet.data?.[0]?.rowData ?? [];
        if (raw.length > 501) fail('配信用シートの行数');
        const rows = raw.map(({ values = [] }) => values.map(cell => {
            const input = cell.userEnteredValue;
            if (input && typeof input.stringValue !== 'string') fail('配信用シートのセル（プレーンテキスト）');
            return input?.stringValue ?? '';
        }));
        if (!sheetHeaders.every((header, index) => rows[0]?.[index] === header)) fail('配信用シートの見出し');
        return rows.slice(1).flatMap(([id, json]) => {
            if (!id && !json) return [];
            const lessons = parse(json);
            if (lessons.length !== 1 || id !== lessons[0].id) fail('配信用シートの固定ID');
            return lessons;
        });
    }

    root.StudyChronicle = { format, key, parse, merge, list, sheetTitle, sheetSource, sheetRows };
})(typeof window === 'undefined' ? globalThis : window);
