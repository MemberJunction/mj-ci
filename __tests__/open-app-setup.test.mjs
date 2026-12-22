import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    verifyDistManifest,
    buildFallbackDistKey,
    formatUpstreamSiblingsMap,
    collectMjClosureHint,
    dropPlatformBindingPins,
    dropOlderMajorPins,
    preferMjResolutions,
    pinLockstepFamilies,
    memberLifecycleFailure,
    extractAndVerifyArtifact,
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

    it('dropPlatformBindingPins removes platform binary overrides (e.g. @rollup/rollup-linux-x64-gnu)', () => {
        const overrides = {
            '@rollup/rollup-linux-x64-gnu': '4.17.2',
            '@esbuild/linux-x64': '0.24.0',
            'rollup>esbuild': '0.25.0',
            rollup: '4.57.0',
        };
        const dropped = dropPlatformBindingPins(overrides);
        assert.deepEqual(dropped.sort(), ['@esbuild/linux-x64', '@rollup/rollup-linux-x64-gnu']);
        assert.equal('@rollup/rollup-linux-x64-gnu' in overrides, false);
        assert.equal(overrides['rollup>esbuild'], '0.25.0');
        assert.equal(overrides.rollup, '4.57.0');
    });

    it('dropOlderMajorPins keeps only newest major pin (e.g. drops vitest@^3 next to vitest@^4)', () => {
        const overrides = {
            'vitest@^3': '3.2.4',
            'vitest@^4': '4.1.11',
            '@types/express@^4': '4.17.21',
            '@types/express@^5': '5.0.1',
            lodash: '4.17.21',
        };
        const dropped = dropOlderMajorPins(overrides);
        assert.deepEqual(dropped.sort(), ['@types/express@^4', 'vitest@^3']);
        assert.equal('vitest@^3' in overrides, false);
        assert.equal(overrides['vitest@^4'], '4.1.11');
        assert.equal(overrides['@types/express@^5'], '5.0.1');
        assert.equal(overrides.lodash, '4.17.21');
    });

    it('preferMjResolutions prefers MJ version when compatible and keeps owner exception when unmet', () => {
        const overrides = { rollup: '4.62.4', beasties: '0.3.5' };
        const members = [
            {
                Name: 'MJ',
                Lockfile: {
                    Resolutions: [
                        { Name: 'rollup', Version: '4.57.0' },
                        { Name: 'beasties', Version: '0.4.1' },
                    ],
                },
                Packages: [],
            },
            {
                Name: 'bizapps-common',
                Packages: [
                    {
                        PackageJson: {
                            name: '@mj-biz-apps/common-ng',
                            dependencies: { beasties: '0.3.5', rollup: '^4.0.0' },
                        },
                    },
                ],
            },
        ];
        preferMjResolutions(members, overrides, '/nonexistent-test-dir');
        assert.equal(overrides.rollup, '4.57.0');
        assert.equal(overrides.beasties, '0.4.1');
        assert.equal(overrides['@mj-biz-apps/common-ng>beasties'], '0.3.5');
    });

    it('pinLockstepFamilies pins undeclared sibling family packages matching MJ lockfile version', () => {
        const overrides = { parse5: '8.0.0' };
        const members = [
            {
                Name: 'MJ',
                Lockfile: {
                    Resolutions: [
                        { Name: 'parse5', Version: '8.0.0' },
                        { Name: 'parse5-sax-parser', Version: '8.0.0' },
                        { Name: 'unrelated-pkg', Version: '8.0.0' },
                    ],
                },
                Packages: [],
            },
        ];
        const added = pinLockstepFamilies(members, overrides, '/nonexistent-test-dir');
        assert.deepEqual(added, ['parse5-sax-parser@8.0.0']);
        assert.equal(overrides['parse5-sax-parser@^8'], '8.0.0');
        assert.equal('unrelated-pkg@^8' in overrides, false);
    });

    it('memberLifecycleFailure identifies member prebuild/prepare failures and ignores node_modules', () => {
        assert.equal(memberLifecycleFailure('\u001b[31m@mj-biz-apps/caliber-ng prepare: Failed\u001b[0m'), '@mj-biz-apps/caliber-ng (prepare)');
        assert.equal(memberLifecycleFailure('node_modules/.pnpm/esbuild install: Failed'), null);
        assert.equal(memberLifecycleFailure('ERR_PNPM_FETCH_404'), null);
    });

    it('extractAndVerifyArtifact rejects missing manifest when required and does not pollute targetDir', () => {
        const root = mkdtempSync(join(tmpdir(), 'mj-ci-extract-'));
        try {
            const payload = join(root, 'payload');
            const target = join(root, 'target');
            const archive = join(root, 'sib-dist.tar.gz');
            mkdirSync(join(payload, 'packages', 'core', 'dist'), { recursive: true });
            writeFileSync(join(payload, 'packages', 'core', 'dist', 'index.js'), 'export default 1;\n');
            execFileSync('tar', ['-czf', archive, '-C', payload, 'packages']);

            const rejected = extractAndVerifyArtifact({
                archivePath: archive,
                sidecarPath: join(root, 'nonexistent-manifest.json'),
                targetDir: target,
                expectedManifest: baseManifest,
                requireManifest: true,
            });
            assert.equal(rejected.ok, false);
            assert.match(rejected.reason, /missing required dist-manifest\.json/);
            assert.equal(existsSync(join(target, 'packages')), false);

            // With matching manifest sidecar, files are moved into targetDir.
            const sidecar = join(root, 'dist-manifest.json');
            writeFileSync(sidecar, JSON.stringify(baseManifest));
            const accepted = extractAndVerifyArtifact({
                archivePath: archive,
                sidecarPath: sidecar,
                targetDir: target,
                expectedManifest: baseManifest,
                requireManifest: true,
            });
            assert.equal(accepted.ok, true);
            assert.equal(existsSync(join(target, 'packages', 'core', 'dist', 'index.js')), true);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});
