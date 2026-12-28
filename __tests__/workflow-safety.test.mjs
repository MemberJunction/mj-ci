import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');

function yamlFiles() {
    const out = [];
    for (const f of readdirSync(join(ROOT, '.github/workflows'))) {
        if (f.endsWith('.yml') || f.endsWith('.yaml')) out.push(join(ROOT, '.github/workflows', f));
    }
    for (const dir of readdirSync(join(ROOT, 'actions'))) {
        out.push(join(ROOT, 'actions', dir, 'action.yml'));
    }
    return out;
}

describe('workflow and action safety regressions', () => {
    it('contains zero `&& ... || true` bash precedence traps in actions/ and .github/workflows/', () => {
        const hits = [];
        for (const file of yamlFiles()) {
            const lines = readFileSync(file, 'utf8').split('\n');
            lines.forEach((line, idx) => {
                if (/^\s*#/.test(line)) return;
                if (/&&.*\|\|\s*true\b/.test(line)) {
                    hits.push(`${file}:${idx + 1}: ${line.trim()}`);
                }
            });
        }
        assert.deepEqual(hits, []);
    });

    it('contains zero bare `[ -[xfd] ... ] &&` script guards outside `if` statements', () => {
        const hits = [];
        for (const file of yamlFiles()) {
            const lines = readFileSync(file, 'utf8').split('\n');
            lines.forEach((line, idx) => {
                const t = line.trim();
                if (t.startsWith('#') || t.startsWith('if ')) return;
                if (/^\[ -[xfd] .* \] &&/.test(t)) {
                    hits.push(`${file}:${idx + 1}: ${t}`);
                }
            });
        }
        assert.deepEqual(hits, []);
    });

    it('publish-open-app fails loudly if packages released but post-publish App token is missing', () => {
        const text = readFileSync(join(ROOT, 'actions/publish-open-app/action.yml'), 'utf8');
        assert.match(text, /Fail if post-publish App token is missing/);
        assert.match(text, /steps\.tag\.outputs\.released == 'true'\s*\n\s*&& steps\.app-token\.outputs\.token == ''/);
        assert.match(text, /exit 1/);
    });

    it('open-app-setup uses client-id (not app-id) and excludes pull_request_target', () => {
        const text = readFileSync(join(ROOT, 'actions/open-app-setup/action.yml'), 'utf8');
        assert.ok(!/^\s+app-id:/m.test(text), 'must use client-id instead of deprecated app-id');
        assert.match(text, /client-id:\s*\$\{\{\s*inputs\.sibling-read-app-id\s*\}\}/);
        assert.match(text, /github\.event_name != 'pull_request_target'/);
        assert.match(text, /upstream-siblings-json:/);
    });

    it('reusable-build-test writes real upstream-siblings-json into dist-manifest.json and skips draft PRs in aggregator', () => {
        const text = readFileSync(join(ROOT, '.github/workflows/reusable-build-test.yml'), 'utf8');
        assert.match(text, /UPSTREAM_SIBLINGS_JSON:\s*\$\{\{\s*steps\.setup\.outputs\.upstream-siblings-json\s*\}\}/);
        assert.ok(!/upstreamSiblings:\s*\{\s*\}/.test(text), 'must not hardcode empty upstreamSiblings object');
        assert.match(text, /if:\s*always\(\) && \(github\.event_name != 'pull_request' \|\| github\.event\.pull_request\.draft == false\)/);
    });

    it('reusable-changes enforces band-aware migration timestamp watermark using steps.mb.outputs.tip', () => {
        const text = readFileSync(join(ROOT, '.github/workflows/reusable-changes.yml'), 'utf8');
        assert.match(text, /BASE_TIP:\s*\$\{\{\s*steps\.mb\.outputs\.tip\s*\}\}/);
        assert.match(text, /edgeOnlyMigrations/);
    });

    it('reusable-pg-migrations defaults apply_to_postgres to false and uses FETCH_HEAD with safe line iteration', () => {
        const text = readFileSync(join(ROOT, '.github/workflows/reusable-pg-migrations.yml'), 'utf8');
        assert.match(text, /apply_to_postgres:[\s\S]*?default:\s*false/);
        assert.match(text, /git merge-base FETCH_HEAD HEAD/);
        assert.match(text, /while IFS= read -r f/);
    });

    it('reusable-playwright-smoke installs deps outside pnpm workspace and fails loudly when server unreachable', () => {
        const text = readFileSync(join(ROOT, '.github/workflows/reusable-playwright-smoke.yml'), 'utf8');
        assert.match(text, /npm --prefix \/tmp\/mj-smoke-deps install --no-save @playwright\/test @axe-core\/playwright/);
        assert.ok(!/npm install --no-save/.test(text), 'must never run npm install --no-save inside pnpm workspace');
        assert.match(text, /MJAPI is unreachable[\s\S]*?process\.exit\(1\)/);
    });

    it('reusable-repo-checks scans k8s/helm/kubernetes/charts for MJ_DEV_AUTH_ENABLED and runs on non-PR pushes', () => {
        const text = readFileSync(join(ROOT, '.github/workflows/reusable-repo-checks.yml'), 'utf8');
        assert.match(text, /for dir in k8s helm kubernetes charts;/);
        assert.match(text, /if:\s*github\.event_name != 'pull_request' \|\| github\.event\.pull_request\.draft == false/);
    });

    it('reusable-version falls back cleanly for single-branch repos without release-lines metadata', () => {
        const text = readFileSync(join(ROOT, '.github/workflows/reusable-version.yml'), 'utf8');
        assert.match(text, /if \[ ! -f \.github\/scripts\/release-lines\.mjs \] \|\| \[ ! -f release-lines\.json \]; then/);
        assert.match(text, /echo "base=main" >> "\$GITHUB_OUTPUT"/);
        assert.match(text, /echo "dist_tag=latest" >> "\$GITHUB_OUTPUT"/);
    });

    it('publish-open-app matches both @changesets/cli v2 and v3 New tag output lines', () => {
        const text = readFileSync(join(ROOT, 'actions/publish-open-app/action.yml'), 'utf8');
        assert.match(text, /grep -cE '\^ \*\(🦋 \*\)\?New tag:'/);
    });

    it('open-app-setup switches auto mode to published when release-lines.json has an active line on next', () => {
        const text = readFileSync(join(ROOT, 'actions/open-app-setup/action.yml'), 'utf8');
        assert.match(text, /if \[ "\$mode" = next \] && \[ -f release-lines\.json \]; then/);
        assert.match(text, /l\.branch === "next" && \(l\.status === "open" \|\| l\.status === "lts"\)/);
        assert.match(text, /mode=published/);
    });

    it('reusable-repo-checks supports run_test_harnesses boolean input defaulting to true', () => {
        const text = readFileSync(join(ROOT, '.github/workflows/reusable-repo-checks.yml'), 'utf8');
        assert.match(text, /run_test_harnesses:[\s\S]*?type:\s*boolean[\s\S]*?default:\s*true/);
        assert.match(text, /RUN_TEST_HARNESSES:\s*\$\{\{\s*inputs\.run_test_harnesses\s*\}\}/);
        assert.match(text, /if \[ "\$RUN_TEST_HARNESSES" = "true" \]; then/);
    });

    it('publish-open-app skips next changeset cleanup when back-merge targets next or next owns a non-EOL line', () => {
        const text = readFileSync(join(ROOT, 'actions/publish-open-app/action.yml'), 'utf8');
        assert.match(text, /if \[ "\$BACK_MERGE" = "next" \]; then/);
        assert.match(text, /l\.branch === "next" && l\.status !== "eol"/);
    });

    it('open-app-setup passes published-install via env instead of interpolating into run:', () => {
        const text = readFileSync(join(ROOT, 'actions/open-app-setup/action.yml'), 'utf8');
        assert.match(text, /PUBLISHED_INSTALL:\s*\$\{\{\s*inputs\.published-install\s*\}\}/);
        assert.match(text, /run:\s*eval "\$PUBLISHED_INSTALL"/);
    });

    it('reusable-release-readiness falls back to git tag when ci/lib/last-release.sh is absent', () => {
        const text = readFileSync(join(ROOT, '.github/workflows/reusable-release-readiness.yml'), 'utf8');
        assert.match(text, /if \[ -f \.\/ci\/lib\/last-release\.sh \]; then/);
        assert.match(text, /git tag --list 'v\*' --sort=-v:refname \| head -1/);
    });

    it('reusable-backport documents that GITHUB_TOKEN does not trigger pull_request runs or push workflow edits', () => {
        const text = readFileSync(join(ROOT, '.github/workflows/reusable-backport.yml'), 'utf8');
        assert.match(text, /do not trigger `pull_request` workflow/);
        assert.match(text, /workflows: write/);
    });

    it('reusable-version uses persist-credentials: false and --ignore-scripts', () => {
        const text = readFileSync(join(ROOT, '.github/workflows/reusable-version.yml'), 'utf8');
        assert.match(text, /persist-credentials:\s*false/);
        assert.match(text, /pnpm install --frozen-lockfile --ignore-scripts/);
    });
});
