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
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
    const files = [
        { Name: 'pnpm-workspace.yaml', Content: BuildWorkspaceYaml(members, rootPkg.PnpmSettings) },
        { Name: '.npmrc', Content: BuildNpmrc() },
        { Name: 'package.json', Content: rootPkg.Content },
    ];
    const result = WriteWorkspaceFiles(parentDir, files, true);
    log(`wrote ${result.Written.join(', ')} at ${parentDir}`);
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
    run('pnpm', ['install', '--no-frozen-lockfile'], { cwd: parentDir });
}

function relink() {
    run('pnpm', ['install', '--no-frozen-lockfile', '--offline', '--ignore-scripts'], { cwd: parentDir });
}

function tryHydrateArtifact({ repo, runId, artifactName, archiveName, targetDir, expectedManifest }) {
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

    // If dist-manifest.json is present (in download dir or inside archive), enforce strict matching.
    const sidecarManifest = path.join(downloadDir, 'dist-manifest.json');
    if (existsSync(sidecarManifest)) {
        const manifest = readJson(sidecarManifest);
        const check = verifyDistManifest(manifest, expectedManifest);
        if (!check.ok) {
            log(`${repo}: strict dist-manifest.json mismatch (${check.reason}); falling back to source build`);
            return false;
        }
    }

    run('tar', ['-xzf', archive, '-C', targetDir]);

    // Check extracted dist-manifest.json if no sidecar was uploaded.
    const extractedManifest = path.join(targetDir, 'dist-manifest.json');
    if (!existsSync(sidecarManifest) && existsSync(extractedManifest)) {
        const manifest = readJson(extractedManifest);
        const check = verifyDistManifest(manifest, expectedManifest);
        if (!check.ok) {
            log(`${repo}: extracted dist-manifest.json mismatch (${check.reason}); reverting to source build`);
            rmSync(extractedManifest, { force: true });
            return false;
        }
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
