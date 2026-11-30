const historyFlowDemoTransport = (function (root) {
    'use strict';

    if (!root.isSecureContext || root.location.protocol !== 'https:') return;
    let observe, user, disconnected = false, identityVersion = 0;

    function setUser(next) {
        if (user?.uid === next?.uid && user !== undefined) return;
        user = next;
        identityVersion += 1;
        observe?.(next);
    }

    async function api(path, method = 'GET', payload, timeout = 12000) {
        const version = identityVersion;
        const response = await root.fetch('/__c4/' + path, {
            method, cache: 'no-store', credentials: 'same-origin', redirect: 'error',
            signal: AbortSignal.timeout(timeout),
            ...(payload === undefined ? {} : {
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            })
        });
        if (response.status === 401 && version === identityVersion) setUser(null);
        if (!response.ok) throw new Error(root.HistoryFlowV2History.syncError);
        return response.json();
    }

    async function reconnect() {
        const version = identityVersion;
        try {
            const next = await api('session');
            if (version === identityVersion) setUser(next);
            disconnected = false;
        } catch (_) {
            disconnected = true;
        }
    }

    return {
        ownerOnly: true,
        observe(handler) { observe = handler; void reconnect(); },
        connectionLost: () => disconnected,
        reconnect,
        async login(_email, password) {
            setUser(await api('session', 'POST', { password }));
            disconnected = false;
        },
        async logout() {
            await api('session', 'DELETE');
            setUser(null);
        },
        state: () => api('state'),
        create: (_uid, attempt) => api('attempts', 'POST', attempt),
        read: (_uid, attemptId) => api('attempts/' + encodeURIComponent(attemptId)),
        list: () => api('attempts'),
        reset: () => api('reset', 'POST', undefined, 45000)
    };
})(window);
