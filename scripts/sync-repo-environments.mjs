/**
 * Idempotent GitHub Environment provisioner for MemberJunction Open App repositories.
 *
 * Provisions:
 *   - `ci-cache-write`  (exact branches: next, main, lts/6.1, lts/6.2)
 *   - `release-ops`     (exact branches: next, main, lts/6.1, lts/6.2)
 *   - `npm-publish`     (exact branches: main, lts/6.1, lts/6.2)
 *
 * Security invariant: NO wildcard branch patterns (such as `lts/**`) are ever permitted.
 * Any branch name containing `*`, `?`, `[`, or `]` is rejected immediately.
 *
 * Usage:
 *   node scripts/sync-repo-environments.mjs --repos MemberJunction/bizapps-common,MemberJunction/bizapps-tasks --dry-run
 *   node scripts/sync-repo-environments.mjs --repos MemberJunction/bizapps-common --branches next,main,lts/6.1,lts/6.2
 */
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const DEFAULT_EXACT_BRANCHES = ['next', 'main', 'lts/6.1', 'lts/6.2'];
export const DEFAULT_PUBLISH_BRANCHES = ['main', 'lts/6.1', 'lts/6.2'];

/** Build canonical environment definitions for a repository. */
export function buildEnvironmentSpecs(branches = DEFAULT_EXACT_BRANCHES) {
    assertExactBranches(branches);
    const publishBranches = branches.filter((b) => b !== 'next');
    return [
        {
            name: 'ci-cache-write',
            branches: [...branches],
            description: 'Exact-branch environment holding BIZAPPS_TURBO_TOKEN and BIZAPPS_TURBO_SIGNATURE_KEY',
        },
        {
            name: 'release-ops',
            branches: [...branches],
            description: 'Exact-branch environment holding release GitHub App key for trusted non-PR workflows',
        },
        {
            name: 'npm-publish',
            branches: publishBranches.length > 0 ? publishBranches : [...DEFAULT_PUBLISH_BRANCHES],
            description: 'Exact-branch environment bound to npm OIDC trusted publishers (no next branch)',
        },
    ];
}

/** Reject wildcard/glob branch names to prevent unauthorized lts/* branch creation from gaining secrets. */
export function assertExactBranches(branches) {
    if (!Array.isArray(branches) || branches.length === 0) {
        throw new Error('At least one exact branch name is required.');
    }
    for (const branch of branches) {
        if (!branch || /[*?[\]\s]/.test(branch)) {
            throw new Error(
                `Refusing non-exact branch pattern '${branch}'. Exact branch names only (e.g. next, main, lts/6.1, lts/6.2) — no lts/** wildcards.`,
            );
        }
    }
}

export function parseArgs(argv) {
    const opts = { repos: [], branches: [...DEFAULT_EXACT_BRANCHES], dryRun: false };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--dry-run') {
            opts.dryRun = true;
        } else if (arg === '--repos' && argv[i + 1]) {
            opts.repos = argv[++i]
                .split(',')
                .map((r) => r.trim())
                .filter(Boolean);
        } else if (arg === '--branches' && argv[i + 1]) {
            opts.branches = argv[++i]
                .split(',')
                .map((b) => b.trim())
                .filter(Boolean);
        } else {
            throw new Error(`Unknown argument: ${arg}`);
        }
    }
    assertExactBranches(opts.branches);
    return opts;
}

function ghApi(method, endpoint, body) {
    const args = ['api', '--method', method, endpoint];
    if (body !== undefined) {
        args.push('--input', '-');
    }
    const output = execFileSync('gh', args, {
        encoding: 'utf8',
        input: body !== undefined ? JSON.stringify(body) : undefined,
        stdio: ['pipe', 'pipe', 'pipe'],
    });
    return output ? JSON.parse(output) : null;
}

/**
 * Sync one repository's environments idempotently.
 *
 * @param {string} repo  `owner/name`
 * @param {Array<{name: string, branches: string[]}>} specs
 * @param {{ dryRun?: boolean, apiFn?: typeof ghApi, log?: (msg: string) => void }} [options]
 */
export function syncRepoEnvironments(repo, specs, options = {}) {
    const dryRun = options.dryRun === true;
    const api = options.apiFn ?? ghApi;
    const log = options.log ?? console.log;

    const actions = [];
    for (const spec of specs) {
        assertExactBranches(spec.branches);
        const envEndpoint = `repos/${repo}/environments/${encodeURIComponent(spec.name)}`;
        const envPayload = {
            deployment_branch_policy: {
                protected_branches: false,
                custom_branch_policies: true,
            },
        };
        actions.push({ method: 'PUT', endpoint: envEndpoint, payload: envPayload });
        if (dryRun) {
            log(`[dry-run] PUT ${envEndpoint} (custom_branch_policies=true)`);
        } else {
            api('PUT', envEndpoint, envPayload);
        }

        const policiesEndpoint = `${envEndpoint}/deployment-branch-policies`;
        let existing = [];
        if (!dryRun) {
            const resp = api('GET', policiesEndpoint);
            existing = (resp?.branch_policies ?? []).map((p) => ({ id: p.id, name: p.name }));
        }

        const desiredSet = new Set(spec.branches);
        const existingNames = new Set(existing.map((p) => p.name));

        for (const branch of spec.branches) {
            if (existingNames.has(branch)) {
                log(`[ok] ${repo}/${spec.name} already allows exact branch '${branch}'`);
                continue;
            }
            const addPayload = { name: branch, type: 'branch' };
            actions.push({ method: 'POST', endpoint: policiesEndpoint, payload: addPayload });
            if (dryRun) {
                log(`[dry-run] POST ${policiesEndpoint} name=${branch}`);
            } else {
                api('POST', policiesEndpoint, addPayload);
                log(`[added] ${repo}/${spec.name} -> exact branch '${branch}'`);
            }
        }

        for (const stale of existing) {
            if (!desiredSet.has(stale.name)) {
                const delEndpoint = `${policiesEndpoint}/${stale.id}`;
                actions.push({ method: 'DELETE', endpoint: delEndpoint });
                if (dryRun) {
                    log(`[dry-run] DELETE ${delEndpoint} (stale pattern '${stale.name}')`);
                } else {
                    api('DELETE', delEndpoint);
                    log(`[removed] ${repo}/${spec.name} stale policy '${stale.name}'`);
                }
            }
        }
    }
    return actions;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.repos.length === 0) {
        console.error('Usage: node scripts/sync-repo-environments.mjs --repos owner/repo1,owner/repo2 [--branches next,main,lts/6.1,lts/6.2] [--dry-run]');
        process.exit(1);
    }
    const specs = buildEnvironmentSpecs(opts.branches);
    for (const repo of opts.repos) {
        syncRepoEnvironments(repo, specs, { dryRun: opts.dryRun });
    }
    console.log(`sync-repo-environments: DONE (${opts.repos.length} repo(s), dryRun=${opts.dryRun})`);
}
