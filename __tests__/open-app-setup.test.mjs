import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { verifyDistManifest, buildFallbackDistKey } from '../actions/open-app-setup/mj-next-workspace.mjs';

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
});
