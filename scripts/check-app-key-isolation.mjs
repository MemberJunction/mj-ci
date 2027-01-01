/**
 * Static security guard: APP_PRIVATE_KEY isolation.
 *
 * Fails if `APP_PRIVATE_KEY` appears in:
 *   - any workflow reachable via `pull_request` or `pull_request_target`
 *   - any `backport` workflow (`reusable-backport.yml`, `backport.yml`)
 *   - `actions/open-app-setup/**` (must use separate read-only SIBLING_READ_APP_PRIVATE_KEY)
 *   - `actions/turbo-cache-setup/**`
 *
 * Also enforces that `MJ_DEV_AUTH_ENABLED` is never enabled in committed deployable configs
 * (`Dockerfile*`, `docker-compose.prod*`, Helm/k8s manifests, production env configs).
 */
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { resolve, dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { pullRequestTriggers } from './check-turbo-cache-coverage.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const FORBIDDEN_KEY_RE = /\bAPP_PRIVATE_KEY\b/;
const DEV_AUTH_TRUE_RE = /\bMJ_DEV_AUTH_ENABLED\s*[:=]\s*['"]?(?:true|1|yes)\b/i;

function walkFiles(dir) {
    if (!existsSync(dir)) return [];
    const out = [];
    for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        const st = statSync(full);
        if (st.isDirectory()) {
            out.push(...walkFiles(full));
        } else {
            out.push(full);
        }
    }
    return out;
}

/**
 * Check a single file's content for APP_PRIVATE_KEY violations.
 *
 * @param {string} relPath
 * @param {string} text
 * @returns {string[]}
 */
export function findAppKeyViolations(relPath, text) {
    const normalized = relPath.replace(/\\/g, '/');
    const isBackport = /backport/i.test(normalized);
    const isOpenAppSetup = normalized.includes('actions/open-app-setup/');
    const isTurboCacheSetup = normalized.includes('actions/turbo-cache-setup/');
    const isNotificationGuard = normalized.includes('actions/user-notifications-direct-write-guard/');
    const isWorkflow = normalized.includes('.github/workflows/') && /\.ya?ml$/.test(normalized);

    let mustExclude = isBackport || isOpenAppSetup || isTurboCacheSetup || isNotificationGuard;
    if (isWorkflow && !mustExclude) {
        const triggers = pullRequestTriggers(text);
        if (triggers.has('pull_request') || triggers.has('pull_request_target')) {
            mustExclude = true;
        }
        // Reusable workflows that are NOT explicitly release/publish workflows must not accept APP_PRIVATE_KEY
        if (
            /reusable-(build-test|changes|caret-pins|repo-checks|release-lines-gates|release-readiness|pg-migrations|playwright-smoke|user-notifications-guard)/i.test(
                normalized,
            )
        ) {
            mustExclude = true;
        }
    }

    if (!mustExclude) return [];
    const violations = [];
    text.split('\n').forEach((line, idx) => {
        if (FORBIDDEN_KEY_RE.test(line)) {
            violations.push(`${normalized}:${idx + 1}: forbidden reference to APP_PRIVATE_KEY in isolated file`);
        }
    });
    return violations;
}

/**
 * Check deployable config files for committed MJ_DEV_AUTH_ENABLED=true.
 *
 * @param {string} relPath
 * @param {string} text
 * @returns {string[]}
 */
export function findDevAuthConfigViolations(relPath, text) {
    const base = relPath.replace(/\\/g, '/').split('/').pop() ?? '';
    const isDeployable =
        /^Dockerfile(\.|$)/i.test(base) ||
        /^docker-compose\.prod/i.test(base) ||
        /(?:^|\/)(helm|k8s|kubernetes|charts)\//i.test(relPath) ||
        /\.prod\.env$/i.test(base);
    if (!isDeployable) return [];
    const violations = [];
    text.split('\n').forEach((line, idx) => {
        if (/^\s*#/.test(line)) return;
        if (DEV_AUTH_TRUE_RE.test(line)) {
            violations.push(`${relPath}:${idx + 1}: MJ_DEV_AUTH_ENABLED must never be enabled in committed deployable config`);
        }
    });
    return violations;
}

export function checkRepo(root = REPO_ROOT) {
    const violations = [];
    let filesChecked = 0;

    for (const subdir of [
        '.github/workflows',
        'actions/open-app-setup',
        'actions/turbo-cache-setup',
        'actions/user-notifications-direct-write-guard',
    ]) {
        for (const full of walkFiles(resolve(root, subdir))) {
            const rel = relative(root, full);
            const text = readFileSync(full, 'utf8');
            filesChecked++;
            violations.push(...findAppKeyViolations(rel, text));
        }
    }

    for (const full of walkFiles(root)) {
        const rel = relative(root, full);
        if (rel.startsWith('.git/') || rel.startsWith('node_modules/')) continue;
        violations.push(...findDevAuthConfigViolations(rel, readFileSync(full, 'utf8')));
    }

    return { filesChecked, violations };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
    const root = process.argv[2] ? resolve(process.argv[2]) : REPO_ROOT;
    const result = checkRepo(root);
    if (result.filesChecked === 0) {
        console.error(`::error::check-app-key-isolation checked 0 files in ${root}`);
        process.exit(1);
    }
    if (result.violations.length > 0) {
        for (const v of result.violations) console.error(`::error::${v}`);
        process.exit(1);
    }
    console.log(`check-app-key-isolation: PASS (${result.filesChecked} file(s) verified)`);
}
