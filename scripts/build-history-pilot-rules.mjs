import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const owner = "    function owner(uid) {\n" +
    "      return request.auth != null && request.auth.uid == uid\n" +
    "        && request.auth.token.firebase.sign_in_provider == 'password';\n" +
    "    }";

const pilot = `    function passwordOwner(uid) {
      return request.auth != null && request.auth.uid == uid
        && request.auth.token.firebase.sign_in_provider == 'password';
    }

    function owner(uid) {
      return passwordOwner(uid) && pilotIsEnabled(uid);
    }

    function pilotIsEnabled(uid) {
      let grant = get(/databases/$(database)/documents/historyFlowPilot/$(uid)).data;
      return grant.keys().hasOnly(['enabled', 'expiresAt']) && grant.enabled == true
        && grant.expiresAt is timestamp && request.time < grant.expiresAt;
    }

    // The administrator manages eligibility. Clients can discover only their own grant.
    match /historyFlowPilot/{uid} {
      allow get: if passwordOwner(uid);
    }`;

export async function buildHistoryPilotRules() {
    const [demo, baseline] = await Promise.all(['firestore.history-demo.rules', 'firestore.improved.rules']
        .map(name => readFile(new URL('../' + name, import.meta.url), 'utf8')));
    const progress = /^    match \/users\/\{uid\}\/progress\/\{sheetId\} \{[\s\S]*?^    \}/m;
    const exactProgress = rules => rules.match(progress)?.[0].replace(/\s+/g, '');
    if (!exactProgress(baseline) || exactProgress(demo) !== exactProgress(baseline)) {
        throw new Error('The pilot must preserve the confirmed progress grant.');
    }
    if (demo.split(owner).length !== 2) throw new Error('The history Rules ownership predicate changed; review the pilot gate.');
    return demo
        .replace('// Emulator only. No production deployment config refers to this file.',
            '// Account-limited history Rules candidate. Requires separate deployment approval.')
        .replace(owner, pilot);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    process.stdout.write(await buildHistoryPilotRules());
}
