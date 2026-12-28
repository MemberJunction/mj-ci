#!/usr/bin/env node
// Unified `next`-mode workspace builder for MemberJunction Open Apps (shared by MemberJunction/mj-ci).
//
// Subcommands:
//   prepare     resolve MJ commit, clone MJ and transitive sibling Open Apps, generate workspace
//   install     full pnpm install at generated parent workspace
//   fetch-dist  download MJ `mj-dist` and optional upstream `<repo>-dist` artifacts with strict
//               `dist-manifest.json` provenance verification
//   build       build MJ (if not hydrated/cached) and unhydrated sibling packages in topological order
//   verify-manifest  (exported helper used by tests) validate dist-manifest.json against expectations
//
// Security notes:
//   - Non-public sibling cloning uses a separate read-only SIBLING_TOKEN (contents: read, actions: read)
//     passed via git extraheader env var — never in URLs, never using the release App credential.
//   - Fallback MJ dist cache key uses v2 schema:
//       mj-next-dist-v2-${os}-node${nodeMajor}-${mjSha}-${hashOfSortedMjClosurePackageNames}
//     so adding/removing any @memberjunction/* dependency misses cleanly instead of restoring a partial tarball.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const MJ_REPO = 'MemberJunction/MJ';
const MJ_BUILD_WORKFLOW = 'build.yml';
const MJ_DIST_ARTIFACT = 'mj-dist';
const TSX = 'tsx@4.21.0';
const MAX_SIBLINGS = 40;

const appDir = process.env.GITHUB_WORKSPACE ? path.resolve(process.env.GITHUB_WORKSPACE) : process.cwd();
const parentDir = path.dirname(appDir);
const appName = path.basename(appDir);
const mjDir = path.join(parentDir, 'MJ');
const stateFile = path.join(process.env.RUNNER_TEMP || parentDir, 'mj-next-workspace.json');

const startedAt = Date.now();

function log(message) {
    const elapsed = ((Date.now() - startedAt) / 1000).toFixed(0).padStart(4);
    console.log(`[open-app-setup +${elapsed}s] ${message}`);
}

function buildConcurrency() {
    const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
    const byMemory = Math.max(1, Math.floor(os.totalmem() / (3 * 1024 ** 3)));
    return Math.max(1, Math.min(cpus, byMemory));
}

function fail(message) {
    console.log(`::error::open-app-setup: ${message}`);
    process.exit(1);
}

function run(cmd, args, options = {}) {
    log(`$ ${cmd} ${args.join(' ')}`);
    const result = spawnSync(cmd, args, { stdio: 'inherit', ...options });
    if (result.status !== 0) fail(`${cmd} ${args.join(' ')} exited ${result.status ?? result.signal}`);
}

function capture(cmd, args, options = {}) {
    return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options }).trim();
}

function setOutput(name, value) {
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

function summary(markdown) {
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
}

function readJson(file) {
    return JSON.parse(readFileSync(file, 'utf8'));
}

function readState() {
    if (!existsSync(stateFile)) fail(`no state at ${stateFile}; run "prepare" first`);
    return readJson(stateFile);
}

/**
 * Pure provenance verifier for `dist-manifest.json`.
 * Strict matching: commitSha, upstreamMjSha, every upstreamSiblings SHA, and nodeMajor must match.
 *
 * @param {object} manifest
 * @param {{ repo: string, commitSha: string, nodeMajor: number, upstreamMjSha?: string, upstreamSiblings?: Record<string, string> }} expected
 * @returns {{ ok: boolean, reason?: string }}
 */
export function verifyDistManifest(manifest, expected) {
    if (!manifest || typeof manifest !== 'object') {
        return { ok: false, reason: 'missing or non-object dist-manifest.json' };
    }
    if (manifest.repo !== expected.repo) {
        return { ok: false, reason: `repo mismatch (got '${manifest.repo}', expected '${expected.repo}')` };
    }
    if (manifest.commitSha !== expected.commitSha) {
        return { ok: false, reason: `commitSha mismatch (got '${manifest.commitSha}', expected '${expected.commitSha}')` };
    }
    if (Number(manifest.nodeMajor) !== Number(expected.nodeMajor)) {
        return { ok: false, reason: `nodeMajor mismatch (got '${manifest.nodeMajor}', expected '${expected.nodeMajor}')` };
    }
    if (expected.upstreamMjSha && manifest.upstreamMjSha !== expected.upstreamMjSha) {
        return {
            ok: false,
            reason: `upstreamMjSha mismatch (got '${manifest.upstreamMjSha}', expected '${expected.upstreamMjSha}')`,
        };
    }
    if (expected.upstreamSiblings) {
        const actualSiblings = manifest.upstreamSiblings ?? {};
        for (const [depRepo, depSha] of Object.entries(expected.upstreamSiblings)) {
            if (actualSiblings[depRepo] !== depSha) {
                return {
                    ok: false,
                    reason: `upstreamSiblings['${depRepo}'] mismatch (got '${actualSiblings[depRepo]}', expected '${depSha}')`,
                };
            }
        }
    }
    return { ok: true };
}

/**
 * Safe v2 fallback cache key keyed on OS, node major, MJ SHA, and sorted @memberjunction/* closure package names.
 */
export function buildFallbackDistKey({ platform = process.platform, nodeMajor, mjSha, closurePackageNames }) {
    const sorted = [...new Set(closurePackageNames)].sort();
    const hash = createHash('sha256').update(sorted.join('\n')).digest('hex').slice(0, 16);
    return `mj-next-dist-v2-${platform}-node${nodeMajor}-${mjSha}-${hash}`;
}

function resolveMjCommit() {
    const branch = process.env.MJ_BRANCH?.trim() || 'next';
    const override = process.env.MJ_NEXT_REF?.trim();
    if (override) {
        const sha = /^[0-9a-f]{40}$/i.test(override) ? override : lsRemote(`https://github.com/${MJ_REPO}`, override);
        return { sha, runId: findRunFor(MJ_REPO, MJ_BUILD_WORKFLOW, sha), source: `MJ_NEXT_REF=${override}` };
    }
    try {
        const out = capture('gh', [
            'api',
            `repos/${MJ_REPO}/actions/workflows/${MJ_BUILD_WORKFLOW}/runs?branch=${encodeURIComponent(branch)}&event=push&status=success&per_page=1`,
            '--jq',
            '.workflow_runs[0] | "\\(.head_sha) \\(.id)"',
        ]);
        const [sha, runId] = out.split(' ');
        if (/^[0-9a-f]{40}$/i.test(sha)) return { sha, runId, source: `newest MJ ${branch} commit whose build passed` };
    } catch (error) {
        log(`could not read MJ's build runs (${error.message.split('\n')[0]}); using head of ${branch}`);
    }
    return { sha: lsRemote(`https://github.com/${MJ_REPO}`, branch), runId: '', source: `head of MJ ${branch}` };
}

function findRunFor(repo, workflow, sha) {
    try {
        return capture('gh', [
            'api',
            `repos/${repo}/actions/workflows/${workflow}/runs?head_sha=${sha}&status=success&per_page=1`,
            '--jq',
            '.workflow_runs[0].id // ""',
        ]);
    } catch {
        return '';
    }
}

function findCandidateRunIds(repo, artifactName, sha) {
    const ids = [];
    const seen = new Set();
    const pushId = (id) => {
        const s = String(id ?? '').trim();
        if (s && !seen.has(s)) {
            seen.add(s);
            ids.push(s);
        }
    };
    try {
        const raw = capture('gh', [
            'api',
            `repos/${repo}/actions/artifacts?name=${encodeURIComponent(artifactName)}&per_page=30`,
        ]);
        const parsed = JSON.parse(raw);
        for (const art of parsed?.artifacts ?? []) {
            if (art?.expired) continue;
            if (art?.workflow_run?.head_sha === sha && art?.workflow_run?.id) {
                pushId(art.workflow_run.id);
            }
        }
    } catch {
        // Fall through to workflow run lookups.
    }
    for (const wf of ['build.yml', 'ci.yml']) {
        pushId(findRunFor(repo, wf, sha));
    }
    return ids;
}

export function formatUpstreamSiblingsMap(siblingsEntries) {
    const map = {};
    for (const [, s] of siblingsEntries) {
        if (s?.repo && s?.sha) map[s.repo] = s.sha;
    }
    return map;
}

function lsRemote(url, ref) {
    const line = capture('git', ['ls-remote', url, `refs/heads/${ref}`]);
    const sha = line.split(/\s+/)[0];
    if (!/^[0-9a-f]{40}$/i.test(sha)) fail(`could not resolve ${ref} of ${url}`);
    return sha;
}

function shallowClone(url, ref, dir) {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    run('git', ['init', '-q'], { cwd: dir });
    run('git', ['fetch', '-q', '--depth', '1', '--no-tags', url, ref], { cwd: dir });
    run('git', ['checkout', '-q', 'FETCH_HEAD'], { cwd: dir });
    return capture('git', ['rev-parse', 'HEAD'], { cwd: dir });
}

function cloneSiblings() {
    const cloned = new Map();
    const queue = [appDir];
    while (queue.length > 0) {
        const repoDir = queue.shift();
        const manifest = path.join(repoDir, 'mj-app.json');
        if (!existsSync(manifest)) continue;
        const dependencies = readJson(manifest).dependencies ?? {};
        for (const [appId, spec] of Object.entries(dependencies)) {
            const url = typeof spec === 'object' ? spec.repository : undefined;
            const match = url?.match(/github\.com\/([^/]+)\/([^/.#]+)/i);
            if (!match) {
                log(`${appId}: no GitHub repository in mj-app.json; it resolves from the registry`);
                continue;
            }
            const [, owner, repo] = match;
            const dirName = repo;
            if (dirName === appName || dirName === 'MJ' || cloned.has(dirName)) continue;
            if (cloned.size >= MAX_SIBLINGS) fail(`more than ${MAX_SIBLINGS} sibling apps; is mj-app.json cyclic?`);
            const target = path.join(parentDir, dirName);
            try {
                const sha = cloneSibling(owner, repo, target);
                const directDeps = Object.values(readJsonIfExists(path.join(target, 'mj-app.json'))?.dependencies ?? {})
                    .map((d) => (typeof d === 'object' ? d.repository : undefined))
                    .map((u) => u?.match(/github\.com\/([^/]+)\/([^/.#]+)/i))
                    .filter(Boolean)
                    .map(([, o, r]) => `${o}/${r}`);
                cloned.set(dirName, { appId, repo: `${owner}/${repo}`, shortName: repo.replace(/^bizapps-/, ''), sha, directDeps });
                queue.push(target);
            } catch (error) {
                rmSync(target, { recursive: true, force: true });
                log(`${owner}/${repo}: not cloned (${error.message.split('\n')[0]}); it resolves from the registry`);
            }
        }
    }
    return cloned;
}

function cloneSibling(owner, repo, target) {
    const url = `https://github.com/${owner}/${repo}`;
    try {
        return shallowCloneQuiet(url, 'next', target);
    } catch (error) {
        const token = process.env.SIBLING_TOKEN;
        if (!token) throw error;
        const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
        return shallowCloneQuiet(url, 'next', target, {
            GIT_CONFIG_COUNT: '1',
            GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
            GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
        });
    }
}

function shallowCloneQuiet(url, ref, dir, extraEnv = {}) {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', ...extraEnv };
    capture('git', ['init', '-q'], { cwd: dir, env });
    capture('git', ['fetch', '-q', '--depth', '1', '--no-tags', url, ref], { cwd: dir, env });
    capture('git', ['checkout', '-q', 'FETCH_HEAD'], { cwd: dir, env });
    return capture('git', ['rev-parse', 'HEAD'], { cwd: dir, env });
}

function generateWorkspace() {
    const libDir = path.join(mjDir, 'packages/MJCLI/src/lib/dev-workspace');
    if (!existsSync(path.join(libDir, 'build.ts'))) fail(`MJ's workspace generator is not at ${libDir}`);
    run('npx', ['--yes', TSX, process.argv[1], 'generate'], {
        cwd: parentDir,
        env: { ...process.env, MJ_WORKSPACE_LIB: libDir },
    });
}

async function generate() {
    const lib = process.env.MJ_WORKSPACE_LIB;
    const { DetectCandidates, LoadRepo, ParseWorkspacePackagesGlobs, SelectAppGlobs } = await import(path.join(lib, 'detect.ts'));
    const { AssertAppPackageNamesUnique, BuildRootPackageJson, BuildWorkspaceYaml, BuildNpmrc } = await import(path.join(lib, 'build.ts'));
    const { WriteWorkspaceFiles } = await import(path.join(lib, 'write.ts'));
    const members = withOwnAppGlobs(DetectCandidates(parentDir), { LoadRepo, ParseWorkspacePackagesGlobs, SelectAppGlobs });
    log(`members: ${members.map((m) => m.Name).join(', ')}`);
    AssertAppPackageNamesUnique(members);
    const rootPkg = BuildRootPackageJson(path.basename(parentDir), members);
    for (const conflict of rootPkg.Conflicts ?? []) log(`devDependency conflict on ${conflict.Package}`);
    const overrides = rootPkg.PnpmSettings?.overrides ?? {};
    dropPlatformBindingPins(overrides);
    dropOlderMajorPins(overrides);
    preferMjResolutions(members, overrides);
    pinLockstepFamilies(members, overrides);
    const files = [
        { Name: 'pnpm-workspace.yaml', Content: BuildWorkspaceYaml(members, rootPkg.PnpmSettings) },
        { Name: '.npmrc', Content: BuildNpmrc() },
        { Name: 'package.json', Content: rootPkg.Content },
    ];
    const result = WriteWorkspaceFiles(parentDir, files, true);
    log(`wrote ${result.Written.join(', ')} at ${parentDir}`);
}

/**
 * Platform binaries (rollup's, esbuild's, swc's ...) must be the exact version of the package that
 * loads them. One workspace-wide pin taken from a lockfile hands rollup 4.57 a 4.17 parser, and
 * pkgroll / Vitest builds fail with "ast.body is not iterable" or "Unknown invoke error".
 */
const PLATFORM_BINDING =
    /^(@rollup\/rollup-|@esbuild\/|@rolldown\/binding-|@swc\/core-|lightningcss-|@img\/sharp-|@parcel\/watcher-|@lmdb\/lmdb-|@nx\/nx-|@oxc-[a-z-]+\/binding-|@biomejs\/cli-|turbo-(linux|darwin|windows)-)/;

export function dropPlatformBindingPins(overrides) {
    const dropped = Object.keys(overrides).filter((key) => PLATFORM_BINDING.test(key) && !key.includes('>'));
    for (const key of dropped) delete overrides[key];
    if (dropped.length > 0) log(`dropped ${dropped.length} platform-binding pins: ${dropped.join(', ')}`);
    return dropped;
}

/**
 * For a package resolved in two majors the generator pins each one (e.g. `@types/express@^4` and
 * `@types/express@^5`, or `vitest@^3` and `vitest@^4`). pnpm applies a `name@^old` selector to any
 * dependency whose range intersects it — including `*`. Keep only the newest major pin.
 */
export function dropOlderMajorPins(overrides) {
    const byName = new Map();
    for (const key of Object.keys(overrides)) {
        const match = /^(@?[^@>]+)@\^(\d+)$/.exec(key);
        if (!match) continue;
        const [, name, major] = match;
        if (!byName.has(name)) byName.set(name, []);
        byName.get(name).push({ key, major: Number(major) });
    }
    const dropped = [];
    for (const keys of byName.values()) {
        if (keys.length < 2) continue;
        const newest = Math.max(...keys.map((k) => k.major));
        for (const { key, major } of keys) {
            if (major === newest) continue;
            delete overrides[key];
            dropped.push(key);
        }
    }
    if (dropped.length > 0) log(`dropped ${dropped.length} older-major pins: ${dropped.join(', ')}`);
    return dropped;
}

/**
 * Where MJ and an app's committed lockfiles resolve the same tool to different versions in one
 * major, the generator pins the newest (e.g. rollup 4.62 from apps over MJ's 4.57). CI builds MJ
 * from source, so MJ's resolution wins whenever it satisfies every range a member declares;
 * otherwise the generator's pin stands (with member-scoped `owner>name` exceptions when needed).
 */
export function preferMjResolutions(members, overrides, repoParentDir = parentDir) {
    const mj = members.find((m) => m.Name === 'MJ');
    const resolutions = mj?.Lockfile?.Resolutions;
    if (!Array.isArray(resolutions)) return [];
    const mjVersions = new Map();
    for (const entry of resolutions) {
        if (!mjVersions.has(entry.Name)) mjVersions.set(entry.Name, new Set());
        mjVersions.get(entry.Name).add(entry.Version);
    }
    const declared = declaredRanges(members, repoParentDir);
    const changed = [];
    for (const [key, pinned] of Object.entries(overrides)) {
        const match = /^(@?[^@>]+)(?:@\^(\d+))?$/.exec(key);
        if (!match || typeof pinned !== 'string' || !/^\d+\.\d+\.\d+/.test(pinned)) continue;
        const [, name] = match;
        const major = pinned.split('.')[0];
        const candidates = [...(mjVersions.get(name) ?? [])].filter((v) => v.split('.')[0] === major && v !== pinned);
        if (candidates.length !== 1 || mjVersions.get(name).has(pinned)) continue;
        const mjVersion = candidates[0];
        const unmet = (declared.get(name) ?? []).filter((d) => !satisfies(mjVersion, d.range));
        if (unmet.some((d) => !d.owner || !satisfies(pinned, d.range))) continue;
        overrides[key] = mjVersion;
        for (const d of unmet) overrides[`${d.owner}>${name}`] = pinned;
        changed.push(
            `${key} ${pinned} -> ${mjVersion}${unmet.length > 0 ? ` (kept ${pinned} for ${unmet.map((d) => d.owner).join(', ')})` : ''}`,
        );
    }
    if (changed.length > 0) log(`kept MJ's lockfile resolution for ${changed.length}: ${changed.join(', ')}`);
    return changed;
}

/**
 * Pin undeclared lockstep family packages (`name-*` or same npm scope) matching a pinned package's
 * version in MJ's lockfile so e.g. `parse5-sax-parser` does not float past `parse5`.
 */
export function pinLockstepFamilies(members, overrides, repoParentDir = parentDir) {
    const mj = members.find((m) => m.Name === 'MJ');
    const resolutions = mj?.Lockfile?.Resolutions;
    if (!Array.isArray(resolutions)) return [];
    const versions = new Map();
    for (const entry of resolutions) {
        if (!versions.has(entry.Name)) versions.set(entry.Name, new Set());
        versions.get(entry.Name).add(entry.Version);
    }
    const declared = declaredRanges(members, repoParentDir);
    const pinned = new Map();
    for (const [key, value] of Object.entries(overrides)) {
        const name = /^(@?[^@>]+)(?:@\^\d+)?$/.exec(key)?.[1];
        if (name && typeof value === 'string' && /^\d+\.\d+\.\d+/.test(value)) pinned.set(name, value);
    }
    const added = [];
    for (const [name, set] of versions) {
        if (
            set.size !== 1 ||
            declared.has(name) ||
            pinned.has(name) ||
            PLATFORM_BINDING.test(name) ||
            name.startsWith('@memberjunction/')
        ) {
            continue;
        }
        const [version] = set;
        for (const [pinnedName, pinnedVersion] of pinned) {
            if (pinnedVersion !== version || !sameFamily(name, pinnedName)) continue;
            overrides[`${name}@${majorRange(version)}`] = version;
            added.push(`${name}@${version}`);
            break;
        }
    }
    if (added.length > 0) log(`pinned ${added.length} lockstep packages with their family: ${added.join(', ')}`);
    return added;
}

function majorRange(version) {
    const [major, minor] = version.split('.');
    return major === '0' ? `~0.${minor}` : `^${major}`;
}

function sameFamily(name, pinnedName) {
    if (name.startsWith(`${pinnedName}-`)) return true;
    const scope = (n) => (n.startsWith('@') ? n.split('/')[0] : null);
    return scope(name) !== null && scope(name) === scope(pinnedName);
}

function declaredRanges(members, repoParentDir = parentDir) {
    const ranges = new Map();
    for (const member of members) {
        const manifests = [
            readJsonIfExists(path.join(repoParentDir, member.Name, 'package.json')),
            ...(member.Packages ?? []).map((p) => p.PackageJson),
        ];
        for (const manifest of manifests) {
            for (const deps of [
                manifest?.dependencies,
                manifest?.devDependencies,
                manifest?.peerDependencies,
                manifest?.optionalDependencies,
            ]) {
                for (const [name, range] of Object.entries(deps ?? {})) {
                    if (!ranges.has(name)) ranges.set(name, []);
                    ranges.get(name).push({ range, owner: manifest?.name });
                }
            }
        }
    }
    return ranges;
}

function satisfies(version, range) {
    const v = parseVersion(version);
    if (!v) return false;
    return range
        .split('||')
        .some((alt) =>
            alt
                .trim()
                .split(/\s+/)
                .every((part) => satisfiesPart(v, part)),
        );
}

function satisfiesPart(v, part) {
    if (part === '*' || part === 'x' || part === '' || part === 'latest') return true;
    const m = /^(\^|~|>=|<=|>|<|=)?v?(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?(-[0-9A-Za-z.-]+)?$/.exec(part);
    if (!m) return false;
    const [, op = '', maj, min = 'x', pat = 'x'] = m;
    const lo = [Number(maj), min === 'x' || min === '*' ? 0 : Number(min), pat === 'x' || pat === '*' ? 0 : Number(pat)];
    const cmp = compareTriples(v, lo);
    if (op === '>=') return cmp >= 0;
    if (op === '>') return cmp > 0;
    if (op === '<') return cmp < 0;
    if (op === '<=') return cmp <= 0;
    if (op === '^') {
        return cmp >= 0 && (lo[0] > 0 ? v[0] === lo[0] : lo[1] > 0 ? v[0] === 0 && v[1] === lo[1] : v[0] === 0 && v[1] === 0 && v[2] === lo[2]);
    }
    if (op === '~' || min === 'x' || pat === 'x') return cmp >= 0 && v[0] === lo[0] && (min === 'x' && op !== '~' ? true : v[1] === lo[1]);
    return cmp === 0;
}

function parseVersion(version) {
    const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function compareTriples(a, b) {
    for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
    return 0;
}

function withOwnAppGlobs(members, { LoadRepo, ParseWorkspacePackagesGlobs, SelectAppGlobs }) {
    const yamlPath = path.join(appDir, 'pnpm-workspace.yaml');
    if (!existsSync(yamlPath)) return members;
    const appGlobs = ParseWorkspacePackagesGlobs(readFileSync(yamlPath, 'utf8')).filter((glob) => {
        const body = glob.replace(/^\.\//, '');
        if (glob.startsWith('!') || body.startsWith('packages/') || body === '.' || body === '') return false;
        try {
            return SelectAppGlobs([glob]).length === 1;
        } catch {
            return false;
        }
    });
    if (appGlobs.length === 0) return members;
    return members.map((member) => (member.Name === appName ? LoadRepo(parentDir, appName, { AppGlobs: appGlobs }) ?? member : member));
}

function readJsonIfExists(file) {
    return existsSync(file) ? readJson(file) : null;
}

function prepare() {
    if (existsSync(path.join(parentDir, '.git'))) fail(`${parentDir} is a git repo; check out the app one level below a plain directory`);
    const mj = resolveMjCommit();
    log(`MJ ${mj.sha} (${mj.source})`);
    shallowClone(`https://github.com/${MJ_REPO}`, mj.sha, mjDir);
    const siblings = cloneSiblings();
    generateWorkspace();
    const nodeMajor = Number(process.versions.node.split('.')[0]);
    const upstreamSiblingsMap = formatUpstreamSiblingsMap([...siblings.entries()]);
    const siblingDirs = [...siblings.keys()].map((dirName) => path.join(parentDir, dirName));
    const distKey = buildFallbackDistKey({
        nodeMajor,
        mjSha: mj.sha,
        closurePackageNames: collectMjClosureHint([appDir, ...siblingDirs]),
    });
    writeFileSync(
        stateFile,
        JSON.stringify({ mjSha: mj.sha, runId: mj.runId, nodeMajor, siblings: Object.fromEntries(siblings) }, null, 2),
    );
    setOutput('mj-dir', mjDir);
    setOutput('mj-sha', mj.sha);
    setOutput('dist-key', distKey);
    setOutput('upstream-siblings-json', JSON.stringify(upstreamSiblingsMap));
    summary(
        [
            '### Built against MemberJunction `next`',
            '',
            `- MJ: [\`${mj.sha.slice(0, 10)}\`](https://github.com/${MJ_REPO}/commit/${mj.sha}) — ${mj.source}`,
            ...[...siblings.entries()].map(([dir, s]) => `- ${dir}: [\`${s.sha.slice(0, 10)}\`](https://github.com/${s.repo}/commit/${s.sha})`),
        ].join('\n'),
    );
}

export function collectMjClosureHint(repoDirs = [appDir]) {
    const names = new Set();
    const scanDir = (root) => {
        const pkgsDir = path.join(root, 'packages');
        if (!existsSync(pkgsDir)) return;
        for (const entry of readdirSync(pkgsDir, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;
            const manifest = readJsonIfExists(path.join(pkgsDir, entry.name, 'package.json'));
            if (!manifest) continue;
            for (const deps of [manifest.dependencies, manifest.devDependencies, manifest.peerDependencies, manifest.optionalDependencies]) {
                for (const name of Object.keys(deps ?? {})) {
                    if (name.startsWith('@memberjunction/')) names.add(name);
                }
            }
        }
    };
    for (const dir of repoDirs) scanDir(dir);
    return [...names].sort();
}

function install() {
    const logFile = path.join(process.env.RUNNER_TEMP || parentDir, 'mj-next-install.log');
    const result = spawnSync('bash', ['-c', `set -o pipefail; pnpm install --no-frozen-lockfile 2>&1 | tee "${logFile}"`], {
        cwd: parentDir,
        stdio: 'inherit',
    });
    if (result.status === 0) return;
    const failedMember = memberLifecycleFailure(readFileSync(logFile, 'utf8'));
    if (!failedMember) fail(`pnpm install exited ${result.status}`);
    // A workspace member's own install-time script can need MJ's dist/, which does not exist until
    // the build step. Dependencies' scripts have already run; finish linking without lifecycle scripts.
    log(`${failedMember} failed at install time, before MJ is built; finishing the install without lifecycle scripts`);
    run('pnpm', ['install', '--no-frozen-lockfile', '--offline', '--ignore-scripts'], { cwd: parentDir });
}

export function memberLifecycleFailure(output) {
    const match = /^(\S+) (preinstall|install|postinstall|prepare): Failed$/m.exec(output.replace(/\x1b\[[0-9;]*m/g, ''));
    if (!match || match[1].includes('node_modules')) return null;
    return `${match[1]} (${match[2]})`;
}

function relink() {
    run('pnpm', ['install', '--no-frozen-lockfile', '--offline', '--ignore-scripts'], { cwd: parentDir });
}

/**
 * Extract an artifact tarball into a staging directory, verify `dist-manifest.json` strictly,
 * and copy into `targetDir` ONLY after verification succeeds (never leaves stale `dist/` behind).
 * When `requireManifest` is true (all sibling `*-dist` artifacts), a missing manifest fails closed.
 */
export function extractAndVerifyArtifact({ archivePath, sidecarPath, targetDir, expectedManifest, requireManifest = false }) {
    const hasSidecar = Boolean(sidecarPath && existsSync(sidecarPath));
    if (hasSidecar) {
        const manifest = readJson(sidecarPath);
        const check = verifyDistManifest(manifest, expectedManifest);
        if (!check.ok) {
            return { ok: false, reason: `strict dist-manifest.json mismatch (${check.reason})` };
        }
    }

    const stageDir = path.join(os.tmpdir(), `mj-hydrate-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
    mkdirSync(stageDir, { recursive: true });
    try {
        const untar = spawnSync('tar', ['-xzf', archivePath, '-C', stageDir], { stdio: 'inherit' });
        if (untar.status !== 0) {
            return { ok: false, reason: `tar extraction exited ${untar.status ?? untar.signal}` };
        }

        const stagedManifest = path.join(stageDir, 'dist-manifest.json');
        if (!hasSidecar) {
            if (!existsSync(stagedManifest)) {
                if (requireManifest) {
                    return { ok: false, reason: 'missing required dist-manifest.json' };
                }
            } else {
                const manifest = readJson(stagedManifest);
                const check = verifyDistManifest(manifest, expectedManifest);
                if (!check.ok) {
                    return { ok: false, reason: `extracted dist-manifest.json mismatch (${check.reason})` };
                }
            }
        }

        // Verification passed — atomically copy staged output into targetDir (excluding manifest sidecar).
        if (existsSync(stagedManifest)) rmSync(stagedManifest, { force: true });
        mkdirSync(targetDir, { recursive: true });
        cpSync(stageDir, targetDir, { recursive: true, force: true });
        return { ok: true };
    } finally {
        rmSync(stageDir, { recursive: true, force: true });
    }
}

function tryHydrateArtifact({ repo, runId, artifactName, archiveName, targetDir, expectedManifest, requireManifest = false }) {
    if (!runId) return false;
    const downloadDir = path.join(process.env.RUNNER_TEMP || parentDir, `dl-${artifactName}`);
    rmSync(downloadDir, { recursive: true, force: true });
    const result = spawnSync('gh', ['run', 'download', String(runId), '-R', repo, '-n', artifactName, '-D', downloadDir], {
        stdio: 'inherit',
    });
    const archive = path.join(downloadDir, archiveName);
    if (result.status !== 0 || !existsSync(archive)) {
        log(`${repo}: artifact ${artifactName} unavailable from run ${runId}; falling back to source build`);
        return false;
    }

    const outcome = extractAndVerifyArtifact({
        archivePath: archive,
        sidecarPath: path.join(downloadDir, 'dist-manifest.json'),
        targetDir,
        expectedManifest,
        requireManifest,
    });
    if (!outcome.ok) {
        log(`${repo}: rejecting ${artifactName} from run ${runId} (${outcome.reason}); falling back to source build`);
        return false;
    }

    log(`${repo}: hydrated ${artifactName} from run ${runId}`);
    return true;
}

function fetchDist() {
    const state = readState();
    const expectedNodeMajor = Number(process.env.EXPECTED_NODE_MAJOR || state.nodeMajor || process.versions.node.split('.')[0]);
    const mjFound = tryHydrateArtifact({
        repo: MJ_REPO,
        runId: state.runId,
        artifactName: MJ_DIST_ARTIFACT,
        archiveName: 'mj-dist.tar.gz',
        targetDir: mjDir,
        expectedManifest: {
            repo: MJ_REPO,
            commitSha: state.mjSha,
            nodeMajor: expectedNodeMajor,
        },
    });
    setOutput('found', mjFound ? 'true' : 'false');

    const hydratedSiblings = [];
    if (process.env.HYDRATE_SIBLINGS === 'true' && state.siblings) {
        const shaByRepo = Object.fromEntries(Object.values(state.siblings).map((s) => [s.repo, s.sha]));
        for (const [dirName, sib] of Object.entries(state.siblings)) {
            const artifactName = `${sib.shortName}-dist`;
            const candidateRunIds = findCandidateRunIds(sib.repo, artifactName, sib.sha);
            const expectedUpstream = {};
            for (const depRepo of sib.directDeps ?? []) {
                if (shaByRepo[depRepo]) expectedUpstream[depRepo] = shaByRepo[depRepo];
            }
            let ok = false;
            for (const sibRunId of candidateRunIds) {
                ok = tryHydrateArtifact({
                    repo: sib.repo,
                    runId: sibRunId,
                    artifactName,
                    archiveName: `${sib.shortName}-dist.tar.gz`,
                    targetDir: path.join(parentDir, dirName),
                    requireManifest: true,
                    expectedManifest: {
                        repo: sib.repo,
                        commitSha: sib.sha,
                        upstreamMjSha: state.mjSha,
                        upstreamSiblings: expectedUpstream,
                        nodeMajor: expectedNodeMajor,
                    },
                });
                if (ok) break;
            }
            if (ok) hydratedSiblings.push(dirName);
        }
    }
    setOutput('hydrated-siblings', hydratedSiblings.join(','));
}

function build() {
    const mjReady = process.env.MJ_DIST_READY === 'true' || restoreCachedDist();
    const hydratedDirs = new Set(
        (process.env.HYDRATED_SIBLINGS ?? '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
            .map((d) => path.join(parentDir, d)),
    );
    if (!mjReady) log('building MJ from source — no matching mj-dist artifact or cache found');
    const projects = workspaceProjects();
    const byName = new Map(projects.map((p) => [p.name, p]));
    const isApp = (p) => isUnder(p.path, appDir);
    const isMj = (p) => isUnder(p.path, mjDir);
    const isHydratedSibling = (p) => [...hydratedDirs].some((dir) => isUnder(p.path, dir));
    const needed = closure(projects.filter(isApp), byName);
    const toBuild = [...needed].filter((name) => {
        const p = byName.get(name);
        return !isApp(p) && !(mjReady && isMj(p)) && !isHydratedSibling(p) && p.manifest.scripts?.build;
    });
    const levels = topologicalLevels(new Set(toBuild), byName);
    log(`building ${toBuild.length} packages in ${levels.length} dependency levels`);
    const env = { ...process.env, NODE_OPTIONS: process.env.NODE_OPTIONS || '--max-old-space-size=4096' };
    const concurrency = buildConcurrency();
    levels.forEach((level, index) => {
        log(`level ${index + 1}/${levels.length}: ${level.length} package(s)`);
        const filters = level.flatMap((name) => ['--filter', name]);
        run('pnpm', ['-r', ...filters, `--workspace-concurrency=${concurrency}`, '--reporter=append-only', 'run', 'build'], {
            cwd: parentDir,
            env,
        });
    });
    if (!mjReady) packDistForCache();
    relink();
}

function restoreCachedDist() {
    const archive = process.env.MJ_DIST_CACHE && path.join(process.env.MJ_DIST_CACHE, 'mj-dist.tar.gz');
    if (!archive || !existsSync(archive)) return false;
    run('tar', ['-xzf', archive, '-C', mjDir]);
    log('MJ build restored from cache');
    return true;
}

function packDistForCache() {
    if (!process.env.MJ_DIST_CACHE) return;
    mkdirSync(process.env.MJ_DIST_CACHE, { recursive: true });
    const archive = path.join(process.env.MJ_DIST_CACHE, 'mj-dist.tar.gz');
    run(
        'bash',
        ['-c', `find packages -name node_modules -prune -o -name dist -type d -prune -print0 | tar --null -czf "${archive}" -T -`],
        { cwd: mjDir },
    );
    log(`packed MJ's build for cache (${(statSync(archive).size / 1024 / 1024).toFixed(0)} MB)`);
    setOutput('built-mj', 'true');
}

function isUnder(child, parent) {
    const rel = path.relative(parent, child);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function workspaceProjects() {
    const listed = JSON.parse(capture('pnpm', ['ls', '-r', '--depth', '-1', '--json'], { cwd: parentDir, maxBuffer: 64 * 1024 * 1024 }));
    return listed
        .filter((p) => p.name && p.path)
        .map((p) => ({ name: p.name, path: p.path, manifest: readJson(path.join(p.path, 'package.json')) }));
}

function workspaceDependencies(project, byName) {
    const m = project.manifest;
    const names = new Set(
        [m.dependencies, m.devDependencies, m.peerDependencies, m.optionalDependencies].flatMap((d) => Object.keys(d ?? {})),
    );
    names.delete(project.name);
    return [...names].filter((name) => byName.has(name));
}

function closure(roots, byName) {
    const seen = new Set();
    const stack = roots.map((p) => p.name);
    while (stack.length > 0) {
        const name = stack.pop();
        if (seen.has(name)) continue;
        seen.add(name);
        stack.push(...workspaceDependencies(byName.get(name), byName));
    }
    return seen;
}

function topologicalLevels(names, byName) {
    const remaining = new Set(names);
    const levels = [];
    while (remaining.size > 0) {
        const ready = [...remaining].filter((name) =>
            workspaceDependencies(byName.get(name), byName).every((dep) => !remaining.has(dep)),
        );
        if (ready.length === 0) {
            log(`dependency cycle among: ${[...remaining].join(', ')} — building together`);
            levels.push([...remaining].sort());
            break;
        }
        ready.sort();
        levels.push(ready);
        for (const name of ready) remaining.delete(name);
    }
    return levels;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
    const command = process.argv[2];
    switch (command) {
        case 'prepare':
            prepare();
            break;
        case 'generate':
            await generate();
            break;
        case 'install':
            install();
            break;
        case 'fetch-dist':
            fetchDist();
            break;
        case 'build':
            build();
            break;
        default:
            fail(`unknown command "${command}"`);
    }
}
