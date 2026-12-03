import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildHistoryReleaseRules } from './build-history-release-rules.mjs';

export async function buildStudyProgressRules(base) {
    // Only extend the checked history candidate, whose ordinary progress grant matches firestore.improved.rules.
    const expected = await buildHistoryReleaseRules();
    const source = (base ?? expected).replace(/^\ufeff/, '').replace(/\r\n/g, '\n');
    if ((source.endsWith('\n') ? source : source + '\n') !== expected) {
        throw new Error('The existing Rules do not match the checked history candidate.');
    }
    const fragment = await readFile(new URL('../docs/firestore.study-progress.fragment.rules', import.meta.url), 'utf8');
    const closing = '  }\n}\n';
    if (!expected.endsWith(closing)) throw new Error('The Firestore Rules base has changed.');
    return expected.slice(0, -closing.length) + '\n' + fragment + closing;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const filename = process.argv[2];
    process.stdout.write(await buildStudyProgressRules(filename ? await readFile(filename, 'utf8') : undefined));
}
