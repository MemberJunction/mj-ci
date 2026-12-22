import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    assertExactBranches,
    buildEnvironmentSpecs,
    syncRepoEnvironments,
    DEFAULT_EXACT_BRANCHES,
} from '../scripts/sync-repo-environments.mjs';

describe('sync-repo-environments', () => {
    it('allows exact branch lists and rejects wildcards like lts/**', () => {
        assert.doesNotThrow(() => assertExactBranches(DEFAULT_EXACT_BRANCHES));
        assert.throws(() => assertExactBranches(['next', 'lts/**']), /wildcards/i);
        assert.throws(() => assertExactBranches(['lts/*']), /wildcards/i);
        assert.throws(() => assertExactBranches(['release-?']), /wildcards/i);
    });

    it('builds ci-cache-write, release-ops, and npm-publish (without next) specs', () => {
        const specs = buildEnvironmentSpecs(['next', 'main', 'lts/6.1', 'lts/6.2']);
        assert.deepEqual(
            specs.map((s) => s.name),
            ['ci-cache-write', 'release-ops', 'npm-publish'],
        );
        assert.deepEqual(specs[2].branches, ['main', 'lts/6.1', 'lts/6.2']);
    });

    it('supports idempotent dry-run without invoking gh api', () => {
        let apiCalls = 0;
        const specs = buildEnvironmentSpecs(['next', 'main', 'lts/6.2']);
        const actions = syncRepoEnvironments('MemberJunction/bizapps-common', specs, {
            dryRun: true,
            apiFn: () => {
                apiCalls++;
                return {};
            },
            log: () => {},
        });
        assert.equal(apiCalls, 0);
        assert.ok(actions.some((a) => a.method === 'PUT' && a.payload.deployment_branch_policy.custom_branch_policies === true));
        assert.ok(actions.some((a) => a.method === 'POST' && a.payload.name === 'lts/6.2'));
    });

    it('requests per_page=100 and removes stale wildcard and non-branch policies when syncing live', () => {
        const calls = [];
        const specs = [buildEnvironmentSpecs(['next', 'main', 'lts/6.2'])[0]];
        syncRepoEnvironments('MemberJunction/bizapps-common', specs, {
            dryRun: false,
            apiFn: (method, endpoint, body) => {
                calls.push({ method, endpoint, body });
                if (method === 'GET') {
                    return {
                        branch_policies: [
                            { id: 1, name: 'next', type: 'branch' },
                            { id: 99, name: 'lts/**', type: 'branch' },
                            { id: 100, name: 'v*', type: 'tag' },
                        ],
                    };
                }
                return {};
            },
            log: () => {},
        });
        assert.ok(calls.some((c) => c.method === 'GET' && c.endpoint.includes('?per_page=100')));
        assert.ok(calls.some((c) => c.method === 'DELETE' && c.endpoint.endsWith('/99')));
        assert.ok(calls.some((c) => c.method === 'DELETE' && c.endpoint.endsWith('/100')));
        assert.ok(!calls.some((c) => c.method === 'POST' && c.body?.name === 'next'));
        assert.ok(calls.some((c) => c.method === 'POST' && c.body?.name === 'lts/6.2'));
    });
});
