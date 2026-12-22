import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    verifyDistManifest,
    buildFallbackDistKey,
    formatUpstreamSiblingsMap,
    collectMjClosureHint,
} from '../actions/open-app-setup/mj-next-workspace.mjs';

describe('open-app-setup helpers', () => {
    const baseManifest = {
        repo: 'MemberJunction/bizapps-tasks',
        commitSha: 'aaaa111122223333444455556666777788889999',
        upstreamMjSha: 'bbbb111122223333444455556666777788889999',
        upstreamSiblings: { 'MemberJunction/bizapps-common': 'cccc111122223333444455556666777788889999' },
        nodeMajor: 24,
    };

    it('accepts an exact dist-manifest.json match', () => {
        const res = verifyDistManifest(baseManifest, {
            repo: baseManifest.repo,
            commitSha: baseManifest.commitSha,
            upstreamMjSha: baseManifest.upstreamMjSha,
            upstreamSiblings: baseManifest.upstreamSiblings,
            nodeMajor: 24,
        });
        assert.equal(res.ok, true);
    });

    it('rejects upstreamMjSha, upstreamSiblings, or nodeMajor mismatches', () => {
        assert.equal(
            verifyDistManifest(baseManifest, { ...baseManifest, upstreamMjSha: 'dddd111122223333444455556666777788889999' }).ok,
            false,
        );
        assert.equal(
            verifyDistManifest(baseManifest, {
                ...baseManifest,
                upstreamSiblings: { 'MemberJunction/bizapps-common': 'eeee111122223333444455556666777788889999' },
            }).ok,
            false,
        );
        assert.equal(verifyDistManifest(baseManifest, { ...baseManifest, nodeMajor: 22 }).ok, false);
    });

    it('produces deterministic v2 fallback keys sensitive to closure package changes', () => {
        const k1 = buildFallbackDistKey({
            platform: 'linux',
            nodeMajor: 24,
            mjSha: 'abc',
            closurePackageNames: ['@memberjunction/core', '@memberjunction/global'],
        });
        const k2 = buildFallbackDistKey({
            platform: 'linux',
            nodeMajor: 24,
            mjSha: 'abc',
            closurePackageNames: ['@memberjunction/global', '@memberjunction/core'],
        });
        const k3 = buildFallbackDistKey({
            platform: 'linux',
            nodeMajor: 24,
            mjSha: 'abc',
            closurePackageNames: ['@memberjunction/core', '@memberjunction/global', '@memberjunction/ai-core'],
        });
        assert.equal(k1, k2);
        assert.notEqual(k1, k3);
        assert.match(k1, /^mj-next-dist-v2-linux-node24-abc-[0-9a-f]{16}$/);
    });

    it('round-trips upstream-siblings-json into dist-manifest.json verification', () => {
        const json = JSON.stringify(
            formatUpstreamSiblingsMap([
                ['bizapps-common', { repo: 'MemberJunction/bizapps-common', sha: baseManifest.upstreamSiblings['MemberJunction/bizapps-common'] }],
            ]),
        );
        const manifest = { ...baseManifest, upstreamSiblings: JSON.parse(json) };
        assert.equal(verifyDistManifest(manifest, baseManifest).ok, true);
    });

    it('collectMjClosureHint scans both app and cloned sibling repos', () => {
        const root = mkdtempSync(join(tmpdir(), 'mj-ci-closure-'));
        try {
            const appPkgDir = join(root, 'app', 'packages', 'server');
            const sibPkgDir = join(root, 'sib', 'packages', 'entities');
            mkdirSync(appPkgDir, { recursive: true });
            mkdirSync(sibPkgDir, { recursive: true });
            writeFileSync(
                join(appPkgDir, 'package.json'),
                JSON.stringify({ dependencies: { '@memberjunction/core': '6.3.0', lodash: '^4.17.21' } }),
            );
            writeFileSync(
                join(sibPkgDir, 'package.json'),
                JSON.stringify({ peerDependencies: { '@memberjunction/global': '>=6.3.0 <6.4.0' } }),
            );
            assert.deepEqual(collectMjClosureHint([join(root, 'app'), join(root, 'sib')]), [
                '@memberjunction/core',
                '@memberjunction/global',
            ]);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});
