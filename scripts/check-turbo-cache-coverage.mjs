/**
 * Static security guard for Turbo remote-cache write secrets across workflows and actions.
 *
 * Enforces:
 *   1. Covers all four write-secret names:
 *        TURBO_TOKEN, TURBO_REMOTE_CACHE_SIGNATURE_KEY,
 *        BIZAPPS_TURBO_TOKEN, BIZAPPS_TURBO_SIGNATURE_KEY
 *   2. Any workflow reachable via `pull_request` may mention those secrets ONLY in the exact
 *      single-clause form:
 *        KEY: ${{ github.event_name != 'pull_request' && secrets.<NAME> || '' }}
 *   3. Any workflow reachable via `pull_request_target` (or named `backport` / `reusable-backport`)
 *      MUST NOT mention any Turbo write secret at all — even with a `!= 'pull_request'` guard,
 *      because under `pull_request_target` `github.event_name` is `'pull_request_target'`.
 *   4. No `secrets: inherit` on any `pull_request`- or `pull_request_target`-reachable workflow.
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const TURBO_SECRETS = [
    'TURBO_TOKEN',
    'TURBO_REMOTE_CACHE_SIGNATURE_KEY',
    'BIZAPPS_TURBO_TOKEN',
    'BIZAPPS_TURBO_SIGNATURE_KEY',
];

const PR_TRIGGERS = ['pull_request', 'pull_request_target'];

const SECRET_MENTION = new RegExp(
    String.raw`secrets\s*(?:\.\s*|\[\s*['"])(?:${TURBO_SECRETS.join('|')})\b`,
);

const GATED_LINE = new RegExp(
    String.raw`^\s*(?:-\s+)?[A-Za-z_][A-Za-z0-9_]*:\s*\$\{\{\s*github\.event_name\s*!=\s*'pull_request'\s*&&\s*secrets\.(?:${TURBO_SECRETS.join('|')})\s*\|\|\s*''\s*\}\}\s*(?:#.*)?$`,
);

const SECRETS_INHERIT_LINE = /^\s*secrets:\s*inherit\b/;

/**
 * Extract PR triggers (`pull_request`, `pull_request_target`) from a workflow's top-level `on:`.
 *
 * @param {string} text
 * @returns {Set<string>}
 */
export function pullRequestTriggers(text) {
    const found = new Set();
    let inOn = false;
    for (const line of text.split('\n')) {
        if (/^on:\s*(?:#.*)?$/.test(line)) {
            inOn = true;
            continue;
        }
        const inlineOn = /^on:\s*\[([^\]]+)\]/.exec(line);
        if (inlineOn) {
            for (const t of inlineOn[1].split(',')) {
                if (PR_TRIGGERS.includes(t.trim())) found.add(t.trim());
            }
            break;
        }
        const scalarOn = /^on:\s*([A-Za-z_]+)\s*(?:#.*)?$/.exec(line);
        if (scalarOn) {
            if (PR_TRIGGERS.includes(scalarOn[1])) found.add(scalarOn[1]);
            break;
        }
        if (!inOn) continue;
        if (/^[A-Za-z]/.test(line)) break;
        const trigger = /^ {2}([A-Za-z_]+)\s*:/.exec(line);
        if (trigger && PR_TRIGGERS.includes(trigger[1])) found.add(trigger[1]);
    }
    return found;
}

/**
 * Find every ungated or forbidden Turbo write-secret line in a workflow.
 *
 * @param {string} text
 * @param {Set<string>} triggers
 * @param {{ fileName?: string, isReusable?: boolean }} [options]
 * @returns {string[]}
 */
export function ungatedTurboSecretLines(text, triggers, options = {}) {
    const fileName = options.fileName ?? '';
    const isBackport = /backport/i.test(fileName);
    const isWorkflowCall = /\bworkflow_call\s*:/.test(text);
    const effectivePr = triggers.size > 0 || isWorkflowCall || isBackport;
    if (!effectivePr) return [];

    const banCompletely = triggers.has('pull_request_target') || isBackport;
    const leaks = [];
    text.split('\n').forEach((line, i) => {
        if (/^\s*#/.test(line)) return;
        if (SECRETS_INHERIT_LINE.test(line)) {
            leaks.push(`${i + 1}: forbidden 'secrets: inherit' in PR/reusable/backport workflow`);
            return;
        }
        if (!SECRET_MENTION.test(line)) return;
        if (banCompletely) {
            leaks.push(`${i + 1}: Turbo write secret forbidden in pull_request_target/backport workflow: ${line.trim()}`);
            return;
        }
        if (!GATED_LINE.test(line)) {
            leaks.push(`${i + 1}: ungated Turbo write secret (must use single-clause != 'pull_request' && secrets.X || ''): ${line.trim()}`);
        }
    });
    return leaks;
}

/**
 * Also ensure `reusable-backport.yml` never references turbo-cache-setup, cache save, or PR head checkout.
 *
 * @param {string} text
 * @param {string} fileName
 * @returns {string[]}
 */
export function checkBackportInvariants(text, fileName) {
    if (!/backport/i.test(fileName)) return [];
    const violations = [];
    const lines = text.split('\n');
    lines.forEach((line, idx) => {
        if (/^\s*#/.test(line)) return;
        if (/turbo-cache-setup/.test(line)) {
            violations.push(`${idx + 1}: backport workflow must never invoke turbo-cache-setup`);
        }
        if (/actions\/cache\/save/.test(line)) {
            violations.push(`${idx + 1}: backport workflow must never save caches`);
        }
        if (/pull_request\.head\.(sha|ref)/.test(line)) {
            violations.push(`${idx + 1}: backport workflow must never checkout PR head ref/sha`);
        }
        for (const secret of TURBO_SECRETS) {
            if (line.includes(secret)) {
                violations.push(`${idx + 1}: backport workflow must never mention ${secret}`);
            }
        }
    });
    return violations;
}

export function checkWorkflowDir(workflowDir = resolve(REPO_ROOT, '.github', 'workflows')) {
    if (!existsSync(workflowDir)) return { filesChecked: 0, violations: [] };
    const files = readdirSync(workflowDir)
        .filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
        .sort();

    const violations = [];
    for (const file of files) {
        const text = readFileSync(resolve(workflowDir, file), 'utf8');
        const triggers = pullRequestTriggers(text);
        for (const leak of ungatedTurboSecretLines(text, triggers, { fileName: file })) {
            violations.push(`${file}:${leak}`);
        }
        for (const v of checkBackportInvariants(text, file)) {
            violations.push(`${file}:${v}`);
        }
    }
    return { filesChecked: files.length, violations };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
    const dir = process.argv[2] ? resolve(process.argv[2]) : resolve(REPO_ROOT, '.github', 'workflows');
    const result = checkWorkflowDir(dir);
    if (result.filesChecked === 0) {
        console.error(`::error::check-turbo-cache-coverage found 0 workflow files in ${dir}`);
        process.exit(1);
    }
    if (result.violations.length > 0) {
        for (const v of result.violations) console.error(`::error::${v}`);
        process.exit(1);
    }
    console.log(`check-turbo-cache-coverage: PASS (${result.filesChecked} workflow(s) verified)`);
}
