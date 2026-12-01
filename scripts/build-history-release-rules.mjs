import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const owner = "    function owner(uid) {\n" +
    "      return request.auth != null && request.auth.uid == uid\n" +
    "        && request.auth.token.firebase.sign_in_provider == 'password';\n" +
    "    }";

const release = `    function passwordSignedIn() {
      return request.auth != null
        && request.auth.token.firebase.sign_in_provider == 'password';
    }

    function owner(uid) {
      return passwordSignedIn() && request.auth.uid == uid && historyEnabled();
    }

    function historyEnabled() {
      let settings = get(/databases/$(database)/documents/historyFlowSettings/global).data;
      return settings.keys().hasOnly(['enabled']) && settings.enabled is bool
        && settings.enabled == true;
    }

    // Only administrators using IAM can change the switch. Application SDK users can only get it.
    match /historyFlowSettings/global {
      allow get: if passwordSignedIn();
    }`;

export async function buildHistoryReleaseRules() {
    const [demo, baseline] = await Promise.all(['firestore.history-demo.rules', 'firestore.improved.rules']
        .map(name => readFile(new URL('../' + name, import.meta.url), 'utf8')));
    const progress = /^    match \/users\/\{uid\}\/progress\/\{sheetId\} \{[\s\S]*?^    \}/m;
    const exactProgress = rules => rules.match(progress)?.[0].replace(/\s+/g, '');
    if (!exactProgress(baseline) || exactProgress(demo) !== exactProgress(baseline)) {
        throw new Error('The release must preserve the confirmed progress grant.');
    }
    if (demo.split(owner).length !== 2) throw new Error('The history Rules ownership predicate changed; review the release gate.');
    return demo
        .replace('// Emulator only. No production deployment config refers to this file.',
            '// Production history Rules candidate. Keep the global switch off during rollout.')
        .replace(owner, release);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    process.stdout.write(await buildHistoryReleaseRules());
}
