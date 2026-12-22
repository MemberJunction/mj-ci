/**
 * Static guard: inside a `workflow_call` reusable workflow, `github.workspace` resolves to the
 * CALLER's checkout, not `mj-ci`. Every internal composite action reference in
 * `.github/workflows/reusable-*.yml` MUST therefore be a fully qualified, 40-char hex SHA-pinned
 * `MemberJunction/mj-ci/actions/<name>@<40-char-sha>` reference — never `./`, a tag, or a branch.
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SHA_40_RE = /^[0-9a-f]{40}$/;

/**
 * Inspect a single workflow's YAML text for unpinned or relative internal action refs.
 *
 * @param {string} text
 * @returns {string[]} human-readable violations (`<line>: <reason>`)
 */
export function findInnerActionPinViolations(text) {
    const violations = [];
    const lines = text.split('\n');
    lines.forEach((line, idx) => {
        if (/^\s*#/.test(line)) return;
        const match = /^\s*(?:-\s+)?uses:\s*['"]?([^'"#\s]+)['"]?\s*(?:#.*)?$/.exec(line);
        if (!match) return;
        const ref = match[1];

        if (ref.startsWith('./') || ref.startsWith('../')) {
            violations.push(`${idx + 1}: relative action ref '${ref}' is forbidden inside reusable workflows`);
            return;
        }

        if (ref.startsWith('MemberJunction/mj-ci/')) {
            const atIdx = ref.lastIndexOf('@');
            if (atIdx === -1) {
                violations.push(`${idx + 1}: missing @<40-char-sha> pin on '${ref}'`);
                return;
            }
            const pin = ref.slice(atIdx + 1);
            if (!SHA_40_RE.test(pin)) {
                violations.push(
                    `${idx + 1}: internal ref '${ref}' uses mutable ref '${pin}' (must be a 40-char lowercase hex commit SHA)`,
                );
            }
        }
    });
    return violations;
}

/**
 * Check all reusable-*.yml files in a workflows directory.
 *
 * @param {string} workflowDir
 * @returns {{ filesChecked: number, violations: string[] }}
 */
export function checkWorkflowDir(workflowDir = resolve(REPO_ROOT, '.github', 'workflows')) {
    if (!existsSync(workflowDir)) return { filesChecked: 0, violations: [] };
    const files = readdirSync(workflowDir)
        .filter((f) => f.startsWith('reusable-') && (f.endsWith('.yml') || f.endsWith('.yaml')))
        .sort();
    const violations = [];
    for (const file of files) {
        const text = readFileSync(resolve(workflowDir, file), 'utf8');
        for (const v of findInnerActionPinViolations(text)) {
            violations.push(`${file}:${v}`);
        }
    }
    return { filesChecked: files.length, violations };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
    const dir = process.argv[2] ? resolve(process.argv[2]) : resolve(REPO_ROOT, '.github', 'workflows');
    const result = checkWorkflowDir(dir);
    if (result.filesChecked === 0) {
        console.error(`::error::check-inner-action-pins found 0 reusable-*.yml files in ${dir}`);
        process.exit(1);
    }
    if (result.violations.length > 0) {
        for (const v of result.violations) console.error(`::error::${v}`);
        process.exit(1);
    }
    console.log(`check-inner-action-pins: PASS (${result.filesChecked} reusable workflow(s) verified)`);
}
