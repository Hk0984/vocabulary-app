(function (root) {
    'use strict';
    const core = root.StudyProgressCore;
    const base = 'study-progress-v1:';
    const prefs = { record: 'studyProgressRecords', goal: 'studyProgressGoals', usage: 'studyUsage' };
    const maxLocalRecords = 3000;
    const batchSize = 200;
    const maxPages = 10;

    function browserStorage(storage) {
        const memory = new Map();
        let durable = Boolean(storage);
        function attempt(fn) {
            try { return fn(); }
            catch (_) { durable = false; }
        }
        return {
            get(key) {
                if (memory.has(key)) return memory.get(key);
                const raw = attempt(() => storage.getItem(key));
                return raw ? JSON.parse(raw) : undefined;
            },
            set(key, value) {
                if (attempt(() => { storage.setItem(key, JSON.stringify(value)); return true; })) memory.delete(key);
                else memory.set(key, value);
            },
            delete(key) {
                if (attempt(() => { storage.removeItem(key); return true; })) memory.delete(key);
                else memory.set(key, undefined);
            },
            keys(prefix) {
                const keys = attempt(() => Array.from({ length: storage.length }, (_, index) => storage.key(index)));
                return (durable ? keys : [...new Set([...(keys ?? []), ...memory.keys()])])
                    .filter(key => key?.startsWith(prefix));
            },
            durable: () => durable
        };
    }

    function cloud(db, uid) {
        const collection = type => db.collection('users').doc(uid).collection(prefs[type]);
        const document = (type, id) => collection(type).doc(id);
        const server = { source: 'server' };
        const getRow = snapshot => snapshot.exists ? { ...snapshot.data(), id: snapshot.id } : undefined;
        return {
            async enabled() {
                const snapshot = await db.collection('studyProgressSettings').doc('global').get(server);
                const settings = snapshot.exists ? snapshot.data() : undefined;
                return settings?.enabled === true && Object.keys(settings).length === 1;
            },
            async write(operation) {
                const ref = document(operation.type, operation.id);
                const compare = remote => {
                    if (remote?.mutation === operation.payload.mutation) return { saved: remote };
                    if (operation.payload.source === 'app') {
                        if (remote && (remote.source !== 'app' || remote.sessionId !== operation.payload.sessionId)) {
                            return { conflict: remote };
                        }
                        // A delayed checkpoint must never replace a final or a newer snapshot.
                        if (remote && (!remote.provisional || (operation.payload.provisional &&
                            remote.revision >= operation.payload.revision))) return { saved: remote };
                        return undefined;
                    }
                    if ((remote?.revision ?? 0) !== operation.payload.revision - 1) return { conflict: remote ?? null };
                    return undefined;
                };
                try {
                    return await db.runTransaction(async transaction => {
                        const remote = getRow(await transaction.get(ref));
                        const result = compare(remote);
                        if (result) return result;
                        const { id, ...data } = operation.payload;
                        if (data.source === 'app') data.revision = (remote?.revision ?? 0) + 1;
                        transaction.set(ref, data);
                        return { saved: { id, ...data } };
                    });
                } catch (error) {
                    if (error.code === 'permission-denied') {
                        const current = compare(getRow(await ref.get(server)));
                        if (current) return current;
                    }
                    throw error;
                }
            },
            async list(from, to, type = 'record') {
                const query = collection(type).where('day', '>=', from).where('day', '<=', to).orderBy('day');
                const records = [];
                let cursor;
                for (let page = 0; page < maxPages; page++) {
                    const snapshot = await (cursor ? query.startAfter(cursor) : query).limit(batchSize).get(server);
                    records.push(...snapshot.docs.map(getRow));
                    if (snapshot.docs.length < batchSize) return { records, partial: false };
                    cursor = snapshot.docs.at(-1);
                }
                return { records, partial: true };
            },
            async goals() {
                const snapshot = await collection('goal').where('deleted', '==', false).limit(50).get(server);
                return snapshot.docs.map(getRow);
            }
        };
    }

    function store({ storage, uid, backend, notify = () => {}, online = () => navigator.onLine !== false,
        current = () => true, now = Date.now } = {}) {
        const local = browserStorage(storage);
        const prefix = base + encodeURIComponent(uid) + ':';
        const key = (type, id) => prefix + type + ':' + id;
        const values = type => local.keys(key(type, '')).flatMap(item => {
            try { return [local.get(item)].filter(Boolean); }
            catch (_) { return []; }
        });
        const pending = () => values('op').sort((a, b) => Number(a.type === 'usage') - Number(b.type === 'usage')
            || a.payload.revision - b.payload.revision
            || a.time - b.time || a.payload.mutation.localeCompare(b.payload.mutation));
        const operationKey = op => key('op', op.payload.mutation);
        const conflictKey = (type, id) => key('conflict', type + ':' + id);
        let working, reading, state = 'idle', unsentError = false;

        function items(type, includeDeleted = false) {
            const records = new Map(values(type).map(row => [row.id, row]));
            for (const op of pending()) if (op.type === type) records.set(op.id, op.payload);
            return [...records.values()].filter(row => includeDeleted || !row.deleted);
        }

        function save(type, payload, removed = false, expectedRevision) {
            const id = payload.id;
            const automatic = type === 'usage';
            if (automatic && (local.get(key(type, id)) || local.get(key('op', id)))) return;
            const existing = automatic ? undefined : items(type, true).find(row => row.id === id);
            if (payload.source === 'app' && existing && !existing.provisional) return;
            const mutation = automatic || (payload.source === 'app' && !payload.provisional) ? id : core.id();
            const revision = (expectedRevision ?? existing?.revision ?? 0) + 1;
            const row = removed ? { id, ...(type === 'record' ? { day: payload.day, source: 'manual' } : {}), deleted: true }
                : type === 'goal' ? { ...payload, deleted: false } : payload;
            const op = { type, id, payload: { ...row, revision, mutation }, time: now() };
            local.set(operationKey(op), op);
        }

        function resolve(type, id, keep) {
            const server = local.get(conflictKey(type, id));
            if (!server) return;
            const cached = local.get(key(type, id));
            const remote = server.row && cached?.revision > server.row.revision ? cached : server.row;
            const localValue = pending().filter(op => op.type === type && op.id === id).at(-1)?.payload;
            discard(type, id);
            if (remote) local.set(key(type, id), remote);
            else local.delete(key(type, id));
            local.delete(conflictKey(type, id));
            if (keep && localValue) {
                const { revision, mutation, ...payload } = localValue;
                save(type, payload, payload.deleted);
            }
        }

        function discard(type, id) {
            for (const op of pending()) if (op.type === type && op.id === id) local.delete(operationKey(op));
        }

        function check() {
            if (!online()) { state = 'offline'; return false; }
            if (!backend) { state = 'disabled'; return false; }
            return current();
        }

        async function enabled() {
            if (!check()) return false;
            const canSync = await backend.enabled();
            if (!canSync) state = 'disabled';
            return canSync && current();
        }

        function status() {
            return { state, pending: pending().length, conflicts: values('conflict'), durable: local.durable() };
        }

        function guarded(work) {
            if (working) return working;
            state = 'syncing';
            working = Promise.resolve().then(work).catch(() => { state = online() ? 'error' : 'offline'; })
                .finally(() => { working = undefined; if (current()) notify(); });
            return working;
        }

        async function sendPending() {
            unsentError = true;
            const unblocked = () => pending().filter(op => !local.get(conflictKey(op.type, op.id)));
            for (let batch = unblocked(); batch.length; batch = unblocked()) {
                for (const op of batch) {
                    if (!current() || !online()) return;
                    if (!local.get(operationKey(op)) || local.get(conflictKey(op.type, op.id))) continue;
                    const result = await backend.write(op);
                    if (!current()) return;
                    if (Object.hasOwn(result, 'conflict')) {
                        local.set(conflictKey(op.type, op.id), { type: op.type, id: op.id, row: result.conflict });
                    } else {
                        const savedKey = key(op.type, op.id);
                        const cached = local.get(savedKey);
                        if (!cached || cached.revision <= result.saved.revision) local.set(savedKey, result.saved);
                        local.delete(operationKey(op));
                    }
                }
            }
            unsentError = false;
        }

        function flush() {
            if (!pending().length) return working ?? Promise.resolve();
            return guarded(async () => {
                if (!await enabled()) return;
                await sendPending();
                state = online() ? 'ready' : 'offline';
            });
        }

        function merge(type, remote, predicate, complete) {
            const serverIds = new Set(remote.map(row => row.id));
            if (complete) {
                for (const row of values(type)) if (predicate(row) && !serverIds.has(row.id)) local.delete(key(type, row.id));
            }
            for (const row of remote) {
                if (row.revision >= (local.get(key(type, row.id))?.revision ?? 0)) local.set(key(type, row.id), row);
            }
        }

        function load(ranges) {
            if (reading && ranges.every(([from, to]) => reading.ranges.some(([a, b]) => a <= from && b >= to))) {
                return reading.promise;
            }
            const request = { ranges, promise: read(ranges).finally(() => { if (reading === request) reading = undefined; }) };
            reading = request;
            return request.promise;
        }

        async function read(ranges) {
            while (working) await working;
            let partial = true;
            await guarded(async () => {
                if (!await enabled()) return;
                try { await sendPending(); }
                catch (_) { /* Still try to show remote records while the outbox remains pending. */ }
                if (!check()) return;
                const [results, goals] = await Promise.all([
                    Promise.all(ranges.map(([from, to]) => backend.list(from, to))), backend.goals()
                ]);
                if (!current()) return;
                ranges.forEach(([from, to], index) => {
                    const result = results[index];
                    merge('record', result.records, row => row.day >= from && row.day <= to, !result.partial);
                });
                merge('goal', goals, () => true, goals.length < 50);
                const records = values('record');
                const outside = records.filter(row => !ranges.some(([from, to]) => row.day >= from && row.day <= to));
                outside.sort((a, b) => b.day - a.day);
                for (const row of outside.slice(Math.max(0, maxLocalRecords - (records.length - outside.length)))) {
                    local.delete(key('record', row.id));
                }
                partial = results.some(result => result.partial) || goals.length === 50;
                state = unsentError && pending().length ? 'error' : 'ready';
            });
            return { partial, checkedAt: now() };
        }

        function usageCheckpoint(row) {
            local.set(key('usageDraft', row.id), row);
        }

        function sealUsage(row) {
            save('usage', row);
            local.delete(key('usageDraft', row.id));
        }

        function usage(day) {
            return core.usageTotal([...items('usage'), ...values('usageDraft')], day);
        }

        async function readUsage(day) {
            if (!await enabled()) return false;
            const result = await backend.list(day, day, 'usage');
            if (!current()) return false;
            merge('usage', result.records, row => row.day === day, false);
            for (const row of values('usage')) if (row.day < day - 7) local.delete(key('usage', row.id));
            return !result.partial;
        }

        function publishDraft(session) {
            const draft = local.get(key('draft', session));
            if (!draft || !online() || !backend) return;
            const previous = new Map(items('record').map(row => [row.id, row]));
            for (const row of draft.rows) {
                const old = previous.get(row.id);
                if (old && (!old.provisional || (old.activeMs === row.activeMs && old.offered === row.offered &&
                    old.answered === row.answered && old.confirmed === row.confirmed))) continue;
                save('record', { ...row, provisional: true });
            }
        }

        function checkpoint(session, rows, owner) {
            local.set(key('draft', session), { rows, owner, session });
        }

        function finish(session, rows) {
            for (const row of rows) save('record', row);
            local.delete(key('draft', session));
        }

        function recoverUsage() {
            for (const row of values('usageDraft')) {
                if (now() - row.spans.at(-1) > 30_000) sealUsage(row);
            }
        }

        function recover(owner) {
            recoverUsage();
            for (const draft of values('draft')) {
                if (draft.owner !== owner) continue;
                finish(draft.session, draft.rows);
            }
        }

        function clearCache() {
            for (const type of ['record', 'goal', 'conflict', 'usage']) for (const item of local.keys(key(type, ''))) local.delete(item);
        }

        return { publishDraft, recoverUsage, usageCheckpoint, sealUsage, usage, readUsage, items, save, resolve, status, load, flush, recover, checkpoint, finish, clearCache };
    }

    root.StudyProgressStorage = { base, cloud, store };
})(globalThis);
