// The artifact builder replaces this ID with a hash of the public assets.
const BUILD_ID = "source-v3";
const ASSET_HASHES = null;
const CACHE_PREFIX = "vocab-app:" + self.registration.scope + ":";
const CACHE_NAME = CACHE_PREFIX + BUILD_ID;
const APP_SHELL = [
    "./", "./index.html", "./style.css", "./script.js", "./study-ui.css", "./study-ui.js", "./history-config.js",
    "./study-progress.css", "./study-progress-core.js", "./study-progress-store.js", "./study-progress.js",
    "./study-materials.js", "./study-material-links.js", "./study-srs.js", "./study-workspace.js", "./study-dashboard.js", "./study-chronicle.js",
    "./history-classification.js", "./history-regions.json",
    "./attribute-tags.js", "./choice-dictionary.json", "./history-flow.js", "./history-flow-ui.js", "./history-flow-data.json",
    "./history-flow-config.js", "./history-flow-source.js",
    "./history-flow-v2.js", "./history-flow-v2-catalog.js", "./history-flow-v2-ui.js", "./history-flow-v2-history.js", "./history-flow-v2.css",
    "./history-flow-v2-client.js",
    "./history_questions.js", "./pwa.js", "./manifest.json",
    "./icons/icon-192.png", "./icons/icon-512.png"
];
if (ASSET_HASHES?.["./history-quiz-details.json"]) APP_SHELL.push("./history-quiz-details.json");
for (const name of ["./firebase-app-compat.js", "./firebase-auth-compat.js", "./firebase-firestore-compat.js"]) {
    if (ASSET_HASHES?.[name]) APP_SHELL.push(name);
}
const ASSET_URLS = new Set(APP_SHELL.map(asset => new URL(asset, self.registration.scope).href));
const FLOW_URLS = new Map(Object.keys(ASSET_HASHES || {})
    .filter(asset => ["./history-flow-v2-catalog.json", "./history-flow-v2-review-index.json"].includes(asset) ||
        /^\.\/history-flow-v2-content\/[a-z][a-z0-9_-]{0,63}\.json$/.test(asset))
    .map(asset => [new URL(asset, self.registration.scope).href, ASSET_HASHES[asset]]));

async function verifiedResponse(request, expectedHash) {
    const response = await fetch(request);
    if (!response.ok) throw new Error("Release asset unavailable");
    const digest = await crypto.subtle.digest("SHA-256", await response.clone().arrayBuffer());
    const hash = [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, "0")).join("");
    if (hash !== expectedHash) throw new Error("Release asset version mismatch");
    return response;
}

self.addEventListener("install", event => {
    event.waitUntil((async () => {
        if (!ASSET_HASHES) throw new Error("Use the verified web artifact, not the source directory");
        const verified = await Promise.all(APP_SHELL.map(async asset => {
            const request = new Request(new URL(asset, self.registration.scope), { cache: "reload" });
            const response = await verifiedResponse(request, ASSET_HASHES[asset]);
            return [request, response];
        }));
        const cache = await caches.open(CACHE_NAME);
        try {
            await Promise.all(verified.map(([request, response]) => cache.put(request, response)));
        } catch (error) {
            await caches.delete(CACHE_NAME);
            throw error;
        }
    })());
    // Keep the old worker active until its tabs close; avoid mixed-version screens.
});

self.addEventListener("activate", event => {
    event.waitUntil(caches.keys().then(keys => Promise.all(
        keys.filter(key => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
            .map(key => caches.delete(key))
    )));
    // Legacy/global caches are left alone, and are never read by this worker.
});

self.addEventListener("fetch", event => {
    const url = new URL(event.request.url);
    url.search = "";
    url.hash = "";
    if (event.request.method !== "GET") return;
    if (FLOW_URLS.has(url.href)) {
        event.respondWith(verifiedResponse(new Request(url.href, { cache: "no-cache" }), FLOW_URLS.get(url.href))
            .catch(() => new Response("長文教材を取得できませんでした。", {
                status: 503, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }
            })));
        return;
    }
    if (!ASSET_URLS.has(url.href)) return;
    event.respondWith(caches.open(CACHE_NAME).then(async cache =>
        (await cache.match(url.href)) || new Response(
            "アプリの保存データが不足しています。学習を止め、すべてのアプリタブを閉じて開き直してください。改善しない場合は管理者に連絡してください。",
            { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } }
        )
    ));
});
