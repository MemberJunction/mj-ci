/**
 * Static CI guard: forbid direct writes to `MJ: User Notifications` outside
 * `@memberjunction/notifications` and test / test-cleanup helpers.
 *
 * Blocks:
 *   - `GetEntityObject('MJ: User Notifications', ...)` (single/double/backtick quotes,
 *     optional generic type params, multiline calls)
 *   - `GetEntityObject<MJUserNotificationEntity>(...)` (typed generic, including constant/variable indirection)
 *   - `NewEntity('MJ: User Notifications', ...)` and `NewEntity<MJUserNotificationEntity>(...)` (same variants)
 *
 * Why:
 *   Direct `MJ: User Notifications` entity writes bypass `NotificationEngine`
 *   (`@memberjunction/notifications`), silently skipping user channel preferences,
 *   scoped notification denies, Brand Kit email wrapping, anti-loop headers,
 *   Teams/Slack delivery, mobile/web push, and Unified Inbox provenance metadata.
 *
 * Default allowlist:
 *   1. Any package whose `package.json` declares `"name": "@memberjunction/notifications"`,
 *      plus conventional paths under `packages/Communication/notifications/`,
 *      `packages/Notifications/`, `packages/notifications/`, and `@memberjunction/notifications/`.
 *   2. Test files (`*.spec.*`, `*.test.*`, `*.e2e.*`, `*.integration.*`),
 *      test directories (`__tests__/`, `__mocks__/`, `tests/`, `test/`, `test-harnesses/`,
 *      `test-helpers/`, `test-utils/`, `testing/`, `e2e/`, `packages/TestingFramework/`),
 *      and test cleanup / fixture helper files (e.g. `test-cleanup.ts`, `*-test-cleanup.ts`,
 *      `testCleanup.ts`, `cleanupTests.ts`, `*.test-helper.ts`, `*.test-utils.ts`).
 *   3. Additional caller-configured paths/globs via `--allow-path` / `--allow-paths` /
 *      `NOTIFICATION_GUARD_ALLOW_PATHS`.
 */
import { readFileSync, readdirSync, existsSync, statSync, appendFileSync } from 'node:fs';
import { resolve, join, relative, basename } from 'node:path';
import { pathToFileURL } from 'node:url';

export const TARGET_ENTITY_NAME = 'MJ: User Notifications';
export const TARGET_ENTITY_CLASS = 'MJUserNotificationEntity';
export const NOTIFICATIONS_PACKAGE_NAME = '@memberjunction/notifications';

export const DEFAULT_EXTENSIONS = Object.freeze([
    '.ts',
    '.tsx',
    '.mts',
    '.cts',
    '.js',
    '.jsx',
    '.mjs',
    '.cjs',
]);

const SKIPPED_DIR_NAMES = new Set([
    '.git',
    'node_modules',
    'dist',
    'build',
    'out',
    '.next',
    '.angular',
    '.turbo',
    'coverage',
    'generated',
]);

const DEFAULT_NOTIFICATIONS_PATH_PATTERNS = [
    /^packages\/Communication\/notifications(?:\/|$)/i,
    /^packages\/Notifications(?:\/|$)/i,
    /(?:^|\/)@memberjunction\/notifications(?:\/|$)/i,
];

const TEST_DIR_SEGMENT_RE =
    /(?:^|\/)(?:__tests__|__mocks__|tests|test|test-harnesses|test-helpers|test-utils|testing|e2e)(?:\/|$)/i;

const TESTING_FRAMEWORK_PATH_RE = /^packages\/TestingFramework(?:\/|$)/i;

const TEST_FILE_BASENAME_RE =
    /\.(?:spec|test|e2e|integration)\.(?:[cm]?[jt]sx?)$/i;

const TEST_HELPER_BASENAME_RE =
    /(?:^|[-_.])(?:test[-_.]?(?:cleanup|helpers?|utils?|fixtures?)|cleanup[-_.]?tests?)(?:[-_.][^.]*)?\.[cm]?[jt]sx?$/i;

const TEST_HELPER_CAMEL_BASENAME_RE =
    /[a-z0-9](?:Test(?:Cleanup|Helpers?|Utils?|Fixtures?)|CleanupTests?)(?:[-_.][^.]*)?\.[cm]?[jt]sx?$/;

const REGEX_PRECEDING_CHARS = new Set([
    '=', '(', '[', '{', ',', ';', ':', '!', '?', '&', '|', '^', '~', '+', '-', '*', '%', '<', '>',
]);

const REGEX_PRECEDING_KEYWORDS = new Set([
    'return', 'case', 'throw', 'in', 'of', 'typeof', 'void', 'delete', 'await', 'yield', 'new', 'else', 'do',
]);

/**
 * Matches direct instantiation of `MJ: User Notifications` via `GetEntityObject` or `NewEntity`:
 *   1. Typed generic referencing `MJUserNotificationEntity` (catches both string literals and constant indirection)
 *   2. Literal `'MJ: User Notifications'`, `"MJ: User Notifications"`, or `` `MJ: User Notifications` ``
 *      with optional (possibly nested, multiline) generic type arguments.
 */
const DIRECT_WRITE_RE =
    /\b(GetEntityObject|NewEntity)\s*(?:<\s*(?:[^<>()]|<[^<>()]*>)*\bMJUserNotificationEntity\b(?:[^<>()]|<[^<>()]*>)*>\s*\(|(?:<\s*(?:[^<>()]|<[^<>()]*>)*>\s*)?\(\s*(['"`])MJ: User Notifications\2)/g;

/**
 * Normalize a relative file path to POSIX forward slashes without leading `./` or `/`.
 *
 * @param {string} p
 * @returns {string}
 */
export function normalizeRelPath(p) {
    return p.replace(/\\/g, '/').replace(/^(?:\.\/|\/)+/, '');
}

/**
 * Convert a glob/prefix/exact path pattern into a predicate over normalized relative paths.
 *
 * @param {string} rawPattern
 * @returns {(relPath: string) => boolean}
 */
export function compileAllowPattern(rawPattern) {
    const pattern = normalizeRelPath(rawPattern.trim());
    if (!pattern) return () => false;

    if (pattern.endsWith('/')) {
        return (relPath) => relPath.startsWith(pattern);
    }

    if (/[*?]/.test(pattern)) {
        let regexStr = '^';
        for (let i = 0; i < pattern.length; i++) {
            const ch = pattern[i];
            if (ch === '*') {
                if (pattern[i + 1] === '*') {
                    if (pattern[i + 2] === '/') {
                        regexStr += '(?:.*/)?';
                        i += 2;
                    } else {
                        regexStr += '.*';
                        i += 1;
                    }
                } else {
                    regexStr += '[^/]*';
                }
            } else if (ch === '?') {
                regexStr += '[^/]';
            } else if (/[.+^${}()|[\]\\]/.test(ch)) {
                regexStr += `\\${ch}`;
            } else {
                regexStr += ch;
            }
        }
        regexStr += '$';
        const re = new RegExp(regexStr);
        return (relPath) => re.test(relPath);
    }

    return (relPath) => relPath === pattern || relPath.startsWith(`${pattern}/`);
}

/**
 * Split a comma- or newline-separated allowlist string into cleaned patterns.
 *
 * @param {string | string[] | undefined} input
 * @returns {string[]}
 */
export function parsePathList(input) {
    if (!input) return [];
    const items = Array.isArray(input) ? input : [input];
    const out = [];
    for (const item of items) {
        if (!item) continue;
        for (const part of String(item).split(/[\r\n,]+/)) {
            const trimmed = part.trim();
            if (trimmed && !trimmed.startsWith('#')) {
                out.push(trimmed);
            }
        }
    }
    return out;
}

/**
 * Determine if a character at index `i` in `source` (where `source[i] === '/'`) begins a regex literal.
 *
 * @param {string} source
 * @param {number} i
 * @returns {boolean}
 */
function isRegexStart(source, i) {
    let j = i - 1;
    while (j >= 0 && /[ \t\r\n]/.test(source[j])) j--;
    if (j < 0) return true;
    const prev = source[j];
    if (REGEX_PRECEDING_CHARS.has(prev)) return true;
    if (/[A-Za-z0-9_$]/.test(prev)) {
        let start = j;
        while (start > 0 && /[A-Za-z0-9_$]/.test(source[start - 1])) start--;
        const word = source.slice(start, j + 1);
        return REGEX_PRECEDING_KEYWORDS.has(word);
    }
    return false;
}

/**
 * Produce a comment-blanked copy of `source` (preserving exact offsets and line numbers)
 * alongside a mask identifying indices inside non-code string/regex literals.
 *
 * @param {string} source
 * @returns {{ sanitized: string, nonCodeMask: Uint8Array }}
 */
export function stripCommentsAndMarkStrings(source) {
    const len = source.length;
    const out = new Array(len);
    const nonCodeMask = new Uint8Array(len);

    /** @type {'code' | 'single' | 'double' | 'template' | 'line-comment' | 'block-comment' | 'regex'} */
    let state = 'code';
    /** @type {number[]} */
    const templateBraceStack = [];
    let regexCharClass = false;

    for (let i = 0; i < len; i++) {
        const ch = source[i];
        const next = i + 1 < len ? source[i + 1] : '';

        if (state === 'code') {
            if (ch === '/' && next === '/') {
                out[i] = ' ';
                out[i + 1] = ' ';
                nonCodeMask[i] = 1;
                nonCodeMask[i + 1] = 1;
                i++;
                state = 'line-comment';
            } else if (ch === '/' && next === '*') {
                out[i] = ' ';
                out[i + 1] = ' ';
                nonCodeMask[i] = 1;
                nonCodeMask[i + 1] = 1;
                i++;
                state = 'block-comment';
            } else if (ch === "'") {
                out[i] = ch;
                nonCodeMask[i] = 1;
                state = 'single';
            } else if (ch === '"') {
                out[i] = ch;
                nonCodeMask[i] = 1;
                state = 'double';
            } else if (ch === '`') {
                out[i] = ch;
                nonCodeMask[i] = 1;
                state = 'template';
            } else if (ch === '/' && isRegexStart(source, i)) {
                out[i] = ch;
                nonCodeMask[i] = 1;
                regexCharClass = false;
                state = 'regex';
            } else if (ch === '{' && templateBraceStack.length > 0) {
                templateBraceStack[templateBraceStack.length - 1]++;
                out[i] = ch;
            } else if (ch === '}' && templateBraceStack.length > 0) {
                const top = templateBraceStack[templateBraceStack.length - 1];
                if (top === 0) {
                    templateBraceStack.pop();
                    out[i] = ch;
                    nonCodeMask[i] = 1;
                    state = 'template';
                } else {
                    templateBraceStack[templateBraceStack.length - 1] = top - 1;
                    out[i] = ch;
                }
            } else {
                out[i] = ch;
            }
            continue;
        }

        if (state === 'line-comment') {
            if (ch === '\r' || ch === '\n') {
                out[i] = ch;
                state = 'code';
            } else {
                out[i] = ' ';
                nonCodeMask[i] = 1;
            }
            continue;
        }

        if (state === 'block-comment') {
            if (ch === '*' && next === '/') {
                out[i] = ' ';
                out[i + 1] = ' ';
                nonCodeMask[i] = 1;
                nonCodeMask[i + 1] = 1;
                i++;
                state = 'code';
            } else if (ch === '\r' || ch === '\n') {
                out[i] = ch;
            } else {
                out[i] = ' ';
                nonCodeMask[i] = 1;
            }
            continue;
        }

        if (state === 'single' || state === 'double') {
            const quote = state === 'single' ? "'" : '"';
            out[i] = ch;
            nonCodeMask[i] = 1;
            if (ch === '\\' && i + 1 < len) {
                i++;
                out[i] = source[i];
                nonCodeMask[i] = 1;
            } else if (ch === quote || ch === '\n') {
                state = 'code';
            }
            continue;
        }

        if (state === 'template') {
            if (ch === '\\' && i + 1 < len) {
                out[i] = ch;
                nonCodeMask[i] = 1;
                i++;
                out[i] = source[i];
                nonCodeMask[i] = 1;
            } else if (ch === '$' && next === '{') {
                out[i] = ch;
                out[i + 1] = next;
                i++;
                templateBraceStack.push(0);
                state = 'code';
            } else if (ch === '`') {
                out[i] = ch;
                nonCodeMask[i] = 1;
                state = 'code';
            } else {
                out[i] = ch;
                nonCodeMask[i] = 1;
            }
            continue;
        }

        if (state === 'regex') {
            out[i] = ch;
            nonCodeMask[i] = 1;
            if (ch === '\\' && i + 1 < len) {
                i++;
                out[i] = source[i];
                nonCodeMask[i] = 1;
            } else if (ch === '[') {
                regexCharClass = true;
            } else if (ch === ']') {
                regexCharClass = false;
            } else if ((ch === '/' && !regexCharClass) || ch === '\n') {
                state = 'code';
            }
        }
    }

    return { sanitized: out.join(''), nonCodeMask };
}

/**
 * Discover relative directories inside `root` whose `package.json` has
 * `"name": "@memberjunction/notifications"`.
 *
 * @param {string} root
 * @returns {string[]}
 */
export function findNotificationsPackageDirs(root) {
    /** @type {string[]} */
    const found = [];

    function walk(dir) {
        let entries;
        try {
            entries = readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            if (entry.isDirectory()) {
                if (!SKIPPED_DIR_NAMES.has(entry.name)) {
                    walk(join(dir, entry.name));
                }
            } else if (entry.isFile() && entry.name === 'package.json') {
                try {
                    const pkg = JSON.parse(readFileSync(join(dir, entry.name), 'utf8'));
                    if (pkg?.name === NOTIFICATIONS_PACKAGE_NAME) {
                        found.push(normalizeRelPath(relative(root, dir)));
                    }
                } catch {
                    // Ignore malformed package.json files
                }
            }
        }
    }

    walk(root);
    return found.sort();
}

/**
 * Decide whether a repo-relative file path is allowlisted.
 *
 * @param {string} relPath
 * @param {{
 *   excludeTests?: boolean,
 *   notificationsPackageDirs?: string[],
 *   allowMatchers?: Array<(relPath: string) => boolean>,
 *   allowPaths?: string[],
 * }} [options]
 * @returns {boolean}
 */
export function isAllowedPath(relPath, options = {}) {
    const normalized = normalizeRelPath(relPath);
    const excludeTests = options.excludeTests !== false;

    // 1. Dynamic `@memberjunction/notifications` package directories (detected from package.json)
    if (options.notificationsPackageDirs) {
        for (const pkgDir of options.notificationsPackageDirs) {
            if (pkgDir === '' || normalized === pkgDir || normalized.startsWith(`${pkgDir}/`)) {
                return true;
            }
        }
    }

    // 2. Conventional `@memberjunction/notifications` paths
    if (DEFAULT_NOTIFICATIONS_PATH_PATTERNS.some((re) => re.test(normalized))) {
        return true;
    }

    // 3. Test files, test directories, and test cleanup/helper files
    if (excludeTests) {
        const base = basename(normalized);
        if (
            TEST_FILE_BASENAME_RE.test(base) ||
            TEST_HELPER_BASENAME_RE.test(base) ||
            TEST_HELPER_CAMEL_BASENAME_RE.test(base) ||
            TEST_DIR_SEGMENT_RE.test(normalized) ||
            TESTING_FRAMEWORK_PATH_RE.test(normalized)
        ) {
            return true;
        }
    }

    // 4. Caller-configured allowlist patterns
    const matchers =
        options.allowMatchers ??
        (options.allowPaths ? options.allowPaths.map(compileAllowPattern) : []);
    if (matchers.some((m) => m(normalized))) {
        return true;
    }

    return false;
}

/**
 * Check a single file's source text for forbidden direct `MJ: User Notifications` writes.
 *
 * @param {string} relPath
 * @param {string} content
 * @param {{
 *   excludeTests?: boolean,
 *   notificationsPackageDirs?: string[],
 *   allowMatchers?: Array<(relPath: string) => boolean>,
 *   allowPaths?: string[],
 * }} [options]
 * @returns {Array<{ file: string, line: number, column: number, method: string, snippet: string }>}
 */
export function findDirectWriteViolations(relPath, content, options = {}) {
    const normalized = normalizeRelPath(relPath);
    if (isAllowedPath(normalized, options)) {
        return [];
    }

    const { sanitized, nonCodeMask } = stripCommentsAndMarkStrings(content);
    const lines = content.split(/\r?\n/);
    /** @type {Array<{ file: string, line: number, column: number, method: string, snippet: string }>} */
    const violations = [];

    DIRECT_WRITE_RE.lastIndex = 0;
    let match;
    while ((match = DIRECT_WRITE_RE.exec(sanitized)) !== null) {
        if (nonCodeMask[match.index] === 1) {
            continue;
        }
        const prefix = content.slice(0, match.index);
        const lineBreakParts = prefix.split(/\r?\n/);
        const line = lineBreakParts.length;
        const column = lineBreakParts[lineBreakParts.length - 1].length + 1;
        const snippet = (lines[line - 1] ?? '').trim();
        violations.push({
            file: normalized,
            line,
            column,
            method: match[1],
            snippet,
        });
    }

    return violations;
}

/**
 * Format a clear, actionable single-violation error message.
 *
 * @param {{ file: string, line: number, column: number, method: string, snippet: string }} violation
 * @returns {string}
 */
export function formatViolationMessage(violation) {
    return (
        `${violation.file}:${violation.line}: Direct ${violation.method}('${TARGET_ENTITY_NAME}') is forbidden ` +
        `outside ${NOTIFICATIONS_PACKAGE_NAME}. Use NotificationEngine.Instance.SendNotification(...) ` +
        `from ${NOTIFICATIONS_PACKAGE_NAME} instead.`
    );
}

/**
 * Check whether a file should be scanned based on its extension.
 *
 * @param {string} fileName
 * @param {Set<string>} extensions
 * @returns {boolean}
 */
function isScannableFile(fileName, extensions) {
    const lower = fileName.toLowerCase();
    if (lower.endsWith('.d.ts') || lower.endsWith('.d.mts') || lower.endsWith('.d.cts')) {
        return false;
    }
    for (const ext of extensions) {
        if (lower.endsWith(ext)) return true;
    }
    return false;
}

/**
 * Scan an entire repository (or subdirectory) for direct `MJ: User Notifications` writes.
 *
 * @param {string} [root]
 * @param {{
 *   allowPaths?: string[],
 *   extensions?: string[],
 *   excludeTests?: boolean,
 * }} [options]
 * @returns {{
 *   root: string,
 *   filesChecked: number,
 *   filesSkippedAllowed: number,
 *   notificationsPackageDirs: string[],
 *   violations: Array<{ file: string, line: number, column: number, method: string, snippet: string }>,
 * }}
 */
export function checkRepo(root = process.cwd(), options = {}) {
    const resolvedRoot = resolve(root);
    if (!existsSync(resolvedRoot) || !statSync(resolvedRoot).isDirectory()) {
        throw new Error(`Target directory does not exist: ${resolvedRoot}`);
    }

    const extensions = new Set(
        (options.extensions && options.extensions.length > 0 ? options.extensions : DEFAULT_EXTENSIONS).map((ext) =>
            ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`,
        ),
    );
    const excludeTests = options.excludeTests !== false;
    const notificationsPackageDirs = findNotificationsPackageDirs(resolvedRoot);
    const allowMatchers = parsePathList(options.allowPaths).map(compileAllowPattern);

    /** @type {Array<{ file: string, line: number, column: number, method: string, snippet: string }>} */
    const violations = [];
    let filesChecked = 0;
    let filesSkippedAllowed = 0;

    function walk(dir) {
        const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
            const full = join(dir, entry.name);
            if (entry.isDirectory()) {
                if (!SKIPPED_DIR_NAMES.has(entry.name)) {
                    walk(full);
                }
            } else if (entry.isFile() && isScannableFile(entry.name, extensions)) {
                const rel = normalizeRelPath(relative(resolvedRoot, full));
                if (isAllowedPath(rel, { excludeTests, notificationsPackageDirs, allowMatchers })) {
                    filesSkippedAllowed++;
                    continue;
                }
                filesChecked++;
                const content = readFileSync(full, 'utf8');
                violations.push(
                    ...findDirectWriteViolations(rel, content, {
                        excludeTests: false,
                        notificationsPackageDirs: [],
                        allowMatchers: [],
                    }),
                );
            }
        }
    }

    walk(resolvedRoot);

    return {
        root: resolvedRoot,
        filesChecked,
        filesSkippedAllowed,
        notificationsPackageDirs,
        violations,
    };
}

/**
 * Parse CLI arguments for standalone / CI invocation.
 *
 * @param {string[]} argv
 * @param {Record<string, string | undefined>} [env]
 */
export function parseCliArgs(argv, env = process.env) {
    let root = process.cwd();
    /** @type {string[]} */
    const allowPaths = parsePathList(env.NOTIFICATION_GUARD_ALLOW_PATHS);
    /** @type {string[]} */
    let extensions = [...DEFAULT_EXTENSIONS];
    let excludeTests = env.NOTIFICATION_GUARD_EXCLUDE_TESTS !== 'false';
    let help = false;

    if (env.NOTIFICATION_GUARD_EXTENSIONS) {
        const parsed = parsePathList(env.NOTIFICATION_GUARD_EXTENSIONS);
        if (parsed.length > 0) extensions = parsed;
    }

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--help' || arg === '-h') {
            help = true;
        } else if (arg === '--root' || arg === '--path') {
            const value = argv[++i];
            if (!value) throw new Error(`${arg} requires a directory path`);
            root = value;
        } else if (arg === '--allow-path' || arg === '--allow-paths') {
            const value = argv[++i];
            if (value === undefined) throw new Error(`${arg} requires a value`);
            allowPaths.push(...parsePathList(value));
        } else if (arg === '--extensions') {
            const value = argv[++i];
            if (!value) throw new Error('--extensions requires a comma-separated list');
            extensions = parsePathList(value);
        } else if (arg === '--exclude-tests') {
            excludeTests = true;
        } else if (arg === '--no-exclude-tests' || arg === '--include-tests') {
            excludeTests = false;
        } else if (arg.startsWith('-')) {
            throw new Error(`Unknown option: ${arg}`);
        } else {
            root = arg;
        }
    }

    return { root, allowPaths, extensions, excludeTests, help };
}

function writeGitHubOutput(name, value) {
    if (process.env.GITHUB_OUTPUT) {
        appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
    }
}

function writeStepSummary(result) {
    if (!process.env.GITHUB_STEP_SUMMARY) return;
    if (result.violations.length === 0) {
        appendFileSync(
            process.env.GITHUB_STEP_SUMMARY,
            `### MJ: User Notifications Direct-Write Guard — PASS\n\n` +
                `Scanned **${result.filesChecked}** source file(s) (${result.filesSkippedAllowed} allowlisted file(s) skipped); ` +
                `found **0** direct \`${TARGET_ENTITY_NAME}\` writes.\n`,
        );
        return;
    }

    const rows = result.violations
        .map((v) => `| \`${v.file}:${v.line}\` | \`${v.method}\` | \`${v.snippet.replace(/\|/g, '\\|').slice(0, 120)}\` |`)
        .join('\n');

    appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `### MJ: User Notifications Direct-Write Guard — FAIL (${result.violations.length} violation(s))\n\n` +
            `Direct \`GetEntityObject\` / \`NewEntity\` writes to \`${TARGET_ENTITY_NAME}\` are forbidden outside ` +
            `\`${NOTIFICATIONS_PACKAGE_NAME}\` and test helpers.\n\n` +
            `Route notification creation through \`NotificationEngine.Instance.SendNotification(...)\` ` +
            `from \`${NOTIFICATIONS_PACKAGE_NAME}\`.\n\n` +
            `| Location | Call | Snippet |\n| --- | --- | --- |\n${rows}\n`,
    );
}

function printHelp() {
    console.log(
        [
            'Usage: node scripts/check-user-notifications-direct-write.mjs [options] [root]',
            '',
            'Blocks direct GetEntityObject / NewEntity writes to "MJ: User Notifications"',
            'outside @memberjunction/notifications and test / test-cleanup helpers.',
            '',
            'Options:',
            '  --root, --path <dir>       Directory to scan (default: current working directory)',
            '  --allow-path <pattern>     Additional allowlisted repo-relative path, prefix, or glob (repeatable)',
            '  --allow-paths <list>       Comma- or newline-separated allowlist patterns',
            '  --extensions <list>        Comma-separated file extensions (default: .ts,.tsx,.mts,.cts,.js,.jsx,.mjs,.cjs)',
            '  --no-exclude-tests         Scan test files and test cleanup helpers as well',
            '  -h, --help                 Show this help message',
        ].join('\n'),
    );
}

function main() {
    let parsed;
    try {
        parsed = parseCliArgs(process.argv.slice(2));
    } catch (err) {
        console.error(`::error::check-user-notifications-direct-write: ${err.message}`);
        process.exit(1);
    }

    if (parsed.help) {
        printHelp();
        process.exit(0);
    }

    let result;
    try {
        result = checkRepo(parsed.root, {
            allowPaths: parsed.allowPaths,
            extensions: parsed.extensions,
            excludeTests: parsed.excludeTests,
        });
    } catch (err) {
        console.error(`::error::check-user-notifications-direct-write: ${err.message}`);
        process.exit(1);
    }

    writeGitHubOutput('files-checked', String(result.filesChecked));
    writeGitHubOutput('violations', String(result.violations.length));
    writeStepSummary(result);

    if (result.violations.length > 0) {
        for (const v of result.violations) {
            const msg = formatViolationMessage(v);
            console.error(
                `::error file=${v.file},line=${v.line},col=${v.column},title=Direct MJ: User Notifications write forbidden::${msg}`,
            );
        }
        console.error('');
        console.error(
            `check-user-notifications-direct-write: FAIL (${result.violations.length} violation(s) across ${result.filesChecked} file(s))`,
        );
        console.error('');
        console.error('How to fix:');
        console.error(
            `  - Send notifications via NotificationEngine.Instance.SendNotification(...) from ${NOTIFICATIONS_PACKAGE_NAME}.`,
        );
        console.error(
            `    This enforces user preferences, scoped notification denies, Brand Kit emails, external channels, and Unified Inbox metadata.`,
        );
        console.error(
            `  - To stamp ActionCompletedAt on existing notifications, load via RunView({ EntityName: '${TARGET_ENTITY_NAME}', ResultType: 'entity_object' }).`,
        );
        console.error(
            '  - Allowed by default: @memberjunction/notifications package paths, test files (*.spec.*, *.test.*, __tests__/, tests/), and test cleanup helpers.',
        );
        process.exit(1);
    }

    if (result.filesChecked === 0) {
        console.log(
            `::notice::check-user-notifications-direct-write: scanned 0 non-allowlisted source files in ${result.root} (${result.filesSkippedAllowed} allowlisted file(s) skipped).`,
        );
    }
    console.log(
        `check-user-notifications-direct-write: PASS (${result.filesChecked} file(s) checked, ${result.filesSkippedAllowed} allowlisted file(s) skipped)`,
    );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
    main();
}
