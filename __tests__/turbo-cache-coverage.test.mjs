import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    pullRequestTriggers,
    ungatedTurboSecretLines,
    checkBackportInvariants,
    checkWorkflowDir,
} from '../scripts/check-turbo-cache-coverage.mjs';

const wf = (on, body) => `on:\n${on}\njobs:\n  j:\n    runs-on: ubuntu-latest\n${body}\n`;

describe('check-turbo-cache-coverage', () => {
    it('accepts exact single-clause pull_request guard for BIZAPPS_TURBO_TOKEN and BIZAPPS_TURBO_SIGNATURE_KEY', () => {
        const text = wf(
            '  pull_request:',
            [
                '    env:',
                "      TURBO_TOKEN: ${{ github.event_name != 'pull_request' && secrets.BIZAPPS_TURBO_TOKEN || '' }}",
                "      TURBO_REMOTE_CACHE_SIGNATURE_KEY: ${{ github.event_name != 'pull_request' && secrets.BIZAPPS_TURBO_SIGNATURE_KEY || '' }}",
            ].join('\n'),
        );
        assert.deepEqual(ungatedTurboSecretLines(text, pullRequestTriggers(text)), []);
    });

    it('rejects ungated TURBO_TOKEN and BIZAPPS_TURBO_TOKEN in pull_request workflows', () => {
        const text = wf(
            '  pull_request:',
            [
                '    env:',
                '      TURBO_TOKEN: ${{ secrets.TURBO_TOKEN }}',
                '      BIZAPPS_TURBO_TOKEN: ${{ secrets.BIZAPPS_TURBO_TOKEN }}',
            ].join('\n'),
        );
        assert.equal(ungatedTurboSecretLines(text, pullRequestTriggers(text)).length, 2);
    });

    it('rejects even single-clause guarded secrets on pull_request_target', () => {
        const text = wf(
            '  pull_request_target:',
            "    env:\n      TURBO_TOKEN: ${{ github.event_name != 'pull_request' && secrets.BIZAPPS_TURBO_TOKEN || '' }}",
        );
        assert.equal(ungatedTurboSecretLines(text, pullRequestTriggers(text)).length, 1);
    });

    it('rejects multi-clause or missing-fallback expressions', () => {
        const text = wf(
            '  pull_request:',
            "    env:\n      TURBO_TOKEN: ${{ github.event_name != 'pull_request' && secrets.BIZAPPS_TURBO_TOKEN }}",
        );
        assert.equal(ungatedTurboSecretLines(text, pullRequestTriggers(text)).length, 1);
    });

    it('rejects secrets: inherit in reusable or PR workflows', () => {
        const text = 'on:\n  workflow_call:\njobs:\n  call:\n    secrets: inherit\n';
        assert.equal(ungatedTurboSecretLines(text, new Set()).length, 1);
    });

    it('enforces backport isolation invariants', () => {
        assert.ok(checkBackportInvariants('      - uses: MemberJunction/mj-ci/actions/turbo-cache-setup@abc\n', 'reusable-backport.yml').length >= 1);
        assert.ok(checkBackportInvariants('      - uses: actions/cache/save@abc\n', 'reusable-backport.yml').length >= 1);
        assert.ok(checkBackportInvariants('          ref: ${{ github.event.pull_request.head.sha }}\n', 'reusable-backport.yml').length >= 1);
        assert.ok(checkBackportInvariants('      env:\n        X: ${{ secrets.BIZAPPS_TURBO_TOKEN }}\n', 'reusable-backport.yml').length >= 1);
    });

    it('passes on all repository workflows', () => {
        const result = checkWorkflowDir();
        assert.ok(result.filesChecked >= 11, `expected >= 11 workflows, got ${result.filesChecked}`);
        assert.deepEqual(result.violations, []);
    });
});
