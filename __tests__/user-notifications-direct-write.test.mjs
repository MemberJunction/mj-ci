import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
    findDirectWriteViolations,
    isAllowedPath,
    checkRepo,
    formatViolationMessage,
} from '../scripts/check-user-notifications-direct-write.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT_PATH = resolve(REPO_ROOT, 'scripts/check-user-notifications-direct-write.mjs');

function withTempRepo(files, fn) {
    const dir = mkdtempSync(join(tmpdir(), 'mj-notif-guard-'));
    try {
        for (const [relPath, content] of Object.entries(files)) {
            const full = join(dir, relPath);
            mkdirSync(dirname(full), { recursive: true });
            writeFileSync(full, content, 'utf8');
        }
        return fn(dir);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

describe('check-user-notifications-direct-write — violation detection', () => {
    it('flags GetEntityObject with single, double, and backtick quotes', () => {
        const single = `const n = await md.GetEntityObject('MJ: User Notifications', contextUser);`;
        const dbl = `const n = await md.GetEntityObject("MJ: User Notifications", contextUser);`;
        const backtick = 'const n = await md.GetEntityObject(`MJ: User Notifications`, contextUser);';

        for (const code of [single, dbl, backtick]) {
            const v = findDirectWriteViolations('packages/Server/src/notifier.ts', code);
            assert.equal(v.length, 1, `expected 1 violation for: ${code}`);
            assert.equal(v[0].method, 'GetEntityObject');
            assert.equal(v[0].line, 1);
        }
    });

    it('flags NewEntity with single, double, and backtick quotes', () => {
        const single = `const n = await provider.NewEntity('MJ: User Notifications', contextUser);`;
        const dbl = `const n = await provider.NewEntity("MJ: User Notifications", contextUser);`;
        const backtick = 'const n = await provider.NewEntity(`MJ: User Notifications`, contextUser);';

        for (const code of [single, dbl, backtick]) {
            const v = findDirectWriteViolations('packages/Core/src/alerts.ts', code);
            assert.equal(v.length, 1, `expected 1 violation for: ${code}`);
            assert.equal(v[0].method, 'NewEntity');
        }
    });

    it('flags generic type arguments (simple, nested, and constant-indirected MJUserNotificationEntity)', () => {
        const samples = [
            `const n = await md.GetEntityObject<MJUserNotificationEntity>('MJ: User Notifications', user);`,
            `const n = await md.GetEntityObject<MJUserNotificationEntity>(ENTITY_CONST, user);`,
            `const n = await md.GetEntityObject<BaseEntity>("MJ: User Notifications", user);`,
            `const n = await md.GetEntityObject<Record<string, unknown>>('MJ: User Notifications', user);`,
            `const n = await md.NewEntity<MJUserNotificationEntity>('MJ: User Notifications', user);`,
            `const n = await md.NewEntity<MJUserNotificationEntity>(ENTITY_CONST, user);`,
            `const n = await md.NewEntity<BaseEntity>(\`MJ: User Notifications\`, user);`,
        ];

        for (const code of samples) {
            const v = findDirectWriteViolations('packages/Server/src/service.ts', code);
            assert.equal(v.length, 1, `expected 1 violation for: ${code}`);
        }
    });

    it('flags multiline GetEntityObject and NewEntity calls with accurate line numbers', () => {
        const code = [
            'import { Metadata } from "@memberjunction/core";',
            '',
            'export async function bad(user: unknown) {',
            '    const md = new Metadata();',
            '    const first = await md.GetEntityObject<',
            '        MJUserNotificationEntity',
            '    >(',
            "        'MJ: User Notifications',",
            '        user,',
            '    );',
            '    const second = await md.NewEntity(',
            '        // inline comment between paren and arg',
            '        "MJ: User Notifications",',
            '        user,',
            '    );',
            '    return [first, second];',
            '}',
        ].join('\n');

        const violations = findDirectWriteViolations('packages/Server/src/multiline.ts', code);
        assert.equal(violations.length, 2);
        assert.equal(violations[0].method, 'GetEntityObject');
        assert.equal(violations[0].line, 5);
        assert.equal(violations[1].method, 'NewEntity');
        assert.equal(violations[1].line, 11);
    });

    it('still catches calls after strings containing // or inside template expressions', () => {
        const afterUrl = `const url = "https://example.com"; await md.GetEntityObject('MJ: User Notifications', user);`;
        const inTemplateExpr = 'const label = `${await md.NewEntity(\'MJ: User Notifications\', user)}`;';

        assert.equal(findDirectWriteViolations('packages/Server/src/edge.ts', afterUrl).length, 1);
        assert.equal(findDirectWriteViolations('packages/Server/src/edge.ts', inTemplateExpr).length, 1);
    });

    it('does NOT allowlist production cleanup files that are not test cleanup helpers', () => {
        const code = `const n = await md.GetEntityObject('MJ: User Notifications', user);`;
        assert.equal(findDirectWriteViolations('packages/Server/src/cleanup.ts', code).length, 1);
        assert.equal(findDirectWriteViolations('packages/Server/src/notification-cleanup.ts', code).length, 1);
        assert.equal(findDirectWriteViolations('packages/Server/src/attestation-cleanup.ts', code).length, 1);
    });

    it('formats actionable remediation messages pointing to @memberjunction/notifications and NotificationEngine', () => {
        const [v] = findDirectWriteViolations(
            'packages/Server/src/alerts.ts',
            `const n = await md.GetEntityObject('MJ: User Notifications', user);`,
        );
        const msg = formatViolationMessage(v);
        assert.match(msg, /packages\/Server\/src\/alerts\.ts:1/);
        assert.match(msg, /GetEntityObject\('MJ: User Notifications'\)/);
        assert.match(msg, /@memberjunction\/notifications/);
        assert.match(msg, /NotificationEngine\.Instance\.SendNotification/);
    });
});

describe('check-user-notifications-direct-write — allowlist & non-violations', () => {
    const directWrite = `const n = await md.GetEntityObject<MJUserNotificationEntity>('MJ: User Notifications', user);`;

    it('allows @memberjunction/notifications package paths by convention and via package.json', () => {
        assert.equal(isAllowedPath('packages/Communication/notifications/src/NotificationEngine.ts'), true);
        assert.equal(isAllowedPath('packages/Notifications/src/NotificationEngine.ts'), true);
        assert.equal(isAllowedPath('packages/notifications/src/delivery.ts'), true);
        assert.equal(isAllowedPath('libs/@memberjunction/notifications/src/index.ts'), true);

        withTempRepo(
            {
                'libs/custom-notifications/package.json': JSON.stringify({
                    name: '@memberjunction/notifications',
                    version: '1.0.0',
                }),
                'libs/custom-notifications/src/writer.ts': directWrite,
            },
            (dir) => {
                const res = checkRepo(dir);
                assert.equal(res.violations.length, 0);
                assert.deepEqual(res.notificationsPackageDirs, ['libs/custom-notifications']);
                assert.equal(res.filesSkippedAllowed, 1);
            },
        );
    });

    it('allows test files, test directories, and test cleanup helpers', () => {
        const allowedPaths = [
            'packages/Server/src/notifier.spec.ts',
            'packages/Server/src/notifier.test.ts',
            'packages/Server/src/notifier.test.mjs',
            'packages/Server/src/notifier.spec.js',
            'packages/Server/src/notifier.e2e.ts',
            'packages/Server/src/__tests__/helper.ts',
            'packages/Server/src/__mocks__/notifications.ts',
            'tests/cleanup.ts',
            'test/helpers/notifications.ts',
            'packages/Server/test-harnesses/cleanup.mjs',
            'packages/Server/test-helpers/notifications.ts',
            'packages/Server/test-utils/cleanup.ts',
            'packages/TestingFramework/integration-test-suite/src/cleanup.ts',
            'packages/Server/src/helpers/test-cleanup.ts',
            'packages/Server/src/helpers/notification-test-cleanup.ts',
            'packages/Server/src/helpers/testCleanup.ts',
            'packages/Server/src/helpers/notificationTestCleanup.ts',
            'packages/Server/src/helpers/cleanupTests.ts',
            'packages/Server/src/helpers/notifications.test-helper.ts',
        ];

        for (const rel of allowedPaths) {
            assert.equal(
                findDirectWriteViolations(rel, directWrite).length,
                0,
                `expected ${rel} to be allowlisted`,
            );
        }
    });

    it('supports custom caller-provided allowPaths (exact, directory prefix, and globs)', () => {
        const allowPaths = [
            'packages/MJCoreEntities/src/custom/Permissions/shareNotification.ts',
            'packages/CustomHarness/support/',
            'packages/**/read-state-*.ts',
        ];

        assert.equal(
            findDirectWriteViolations('packages/MJCoreEntities/src/custom/Permissions/shareNotification.ts', directWrite, {
                allowPaths,
            }).length,
            0,
        );
        assert.equal(
            findDirectWriteViolations('packages/CustomHarness/support/seed.ts', directWrite, { allowPaths }).length,
            0,
        );
        assert.equal(
            findDirectWriteViolations('packages/UI/src/read-state-toggle.ts', directWrite, { allowPaths }).length,
            0,
        );
        assert.equal(
            findDirectWriteViolations('packages/UI/src/other.ts', directWrite, { allowPaths }).length,
            1,
        );
    });

    it('ignores commented-out code, string literals, regex literals, and non-matching entity names', () => {
        const cleanCode = [
            "// const a = await md.GetEntityObject('MJ: User Notifications', user);",
            "const x = 1; // md.NewEntity('MJ: User Notifications')",
            '/*',
            ' * Never do this:',
            " * await md.GetEntityObject<MJUserNotificationEntity>('MJ: User Notifications', user);",
            " * await md.NewEntity('MJ: User Notifications', user);",
            ' */',
            `const err = "Do not call GetEntityObject('MJ: User Notifications') or NewEntity('MJ: User Notifications')";`,
            'const re = /[\'"`]MJ: User Notifications[\'"`]/;',
            `export function formatNotification(n: MJUserNotificationEntity): string { return n.Title; }`,
            `const t = await md.GetEntityObject<MJUserNotificationTypeEntity>('MJ: User Notification Types', user);`,
            `const p = await md.GetEntityObject('MJ: User Notification Preferences', user);`,
            `const u = await md.NewEntity('MJ: Users', user);`,
            `const rows = await rv.RunView({ EntityName: 'MJ: User Notifications', ResultType: 'entity_object' });`,
            `await NotificationEngine.Instance.SendNotification({ userId, title, message }, user);`,
        ].join('\n');

        assert.deepEqual(findDirectWriteViolations('packages/Server/src/clean.ts', cleanCode), []);
    });

    it('skips declaration files (.d.ts) and build output directories (dist/, generated/)', () => {
        withTempRepo(
            {
                'packages/Server/src/types.d.ts': directWrite,
                'packages/Server/dist/index.js': directWrite,
                'packages/Server/generated/notif.ts': directWrite,
                'packages/Server/src/ok.ts': `export const ENTITY = 'MJ: User Notifications';\n`,
            },
            (dir) => {
                const res = checkRepo(dir);
                assert.equal(res.filesChecked, 1);
                assert.deepEqual(res.violations, []);
            },
        );
    });
});

describe('check-user-notifications-direct-write — CLI exit codes and self-check', () => {
    it('exits with code 1 and prints actionable ::error:: guidance when violations exist', () => {
        withTempRepo(
            {
                'packages/Server/src/bad.ts': [
                    'export async function send(md: any, user: any) {',
                    "  return md.GetEntityObject('MJ: User Notifications', user);",
                    '}',
                ].join('\n'),
            },
            (dir) => {
                const proc = spawnSync(process.execPath, [SCRIPT_PATH, '--root', dir], { encoding: 'utf8' });
                assert.equal(proc.status, 1);
                assert.match(proc.stderr, /::error file=packages\/Server\/src\/bad\.ts,line=2/);
                assert.match(proc.stderr, /NotificationEngine\.Instance\.SendNotification/);
                assert.match(proc.stderr, /@memberjunction\/notifications/);
            },
        );
    });

    it('exits with code 0 when repo only has allowed paths and clean NotificationEngine usage', () => {
        withTempRepo(
            {
                'packages/Communication/notifications/package.json': JSON.stringify({
                    name: '@memberjunction/notifications',
                }),
                'packages/Communication/notifications/src/NotificationEngine.ts':
                    "export const make = (md: any) => md.GetEntityObject<MJUserNotificationEntity>('MJ: User Notifications');",
                'packages/Server/src/__tests__/cleanup.ts':
                    "export const cleanup = (md: any) => md.NewEntity('MJ: User Notifications');",
                'packages/Server/src/helpers/test-cleanup.ts':
                    "export const wipe = (md: any) => md.GetEntityObject('MJ: User Notifications');",
                'packages/Server/src/notifier.ts':
                    "export async function notify(engine: any, user: any) { return engine.SendNotification({ title: 'Hi' }, user); }",
            },
            (dir) => {
                const proc = spawnSync(process.execPath, [SCRIPT_PATH, '--root', dir], { encoding: 'utf8' });
                assert.equal(proc.status, 0, proc.stderr);
                assert.match(proc.stdout, /PASS \(1 file\(s\) checked, 3 allowlisted file\(s\) skipped\)/);
            },
        );
    });

    it('exits with code 0 when a flagged file is explicitly allowlisted via --allow-path', () => {
        withTempRepo(
            {
                'packages/Client/src/toggle.ts':
                    "export const toggle = (md: any) => md.GetEntityObject('MJ: User Notifications');",
            },
            (dir) => {
                const blocked = spawnSync(process.execPath, [SCRIPT_PATH, '--root', dir], { encoding: 'utf8' });
                assert.equal(blocked.status, 1);

                const allowed = spawnSync(
                    process.execPath,
                    [SCRIPT_PATH, '--root', dir, '--allow-path', 'packages/Client/src/toggle.ts'],
                    { encoding: 'utf8' },
                );
                assert.equal(allowed.status, 0, allowed.stderr);
            },
        );
    });

    it('exits with code 1 when --root points to a non-existent directory', () => {
        const proc = spawnSync(
            process.execPath,
            [SCRIPT_PATH, '--root', join(tmpdir(), 'mj-notif-guard-does-not-exist-99999')],
            { encoding: 'utf8' },
        );
        assert.equal(proc.status, 1);
        assert.match(proc.stderr, /Target directory does not exist/);
    });

    it('supports composite-action env vars (NOTIFICATION_GUARD_ALLOW_PATHS, NOTIFICATION_GUARD_EXCLUDE_TESTS, GITHUB_OUTPUT)', () => {
        withTempRepo(
            {
                'packages/Server/src/custom.ts':
                    "export const x = (md: any) => md?.GetEntityObject('MJ: User Notifications');",
                'packages/Server/src/unit.spec.ts':
                    "export const t = (md: any) => md.NewEntity('MJ: User Notifications');",
            },
            (dir) => {
                const outputFile = join(dir, 'github-output.txt');
                writeFileSync(outputFile, '', 'utf8');

                const withAllow = spawnSync(process.execPath, [SCRIPT_PATH, '--root', dir], {
                    encoding: 'utf8',
                    env: {
                        ...process.env,
                        NOTIFICATION_GUARD_ALLOW_PATHS: '# reviewed exception\npackages/Server/src/custom.ts\n',
                        NOTIFICATION_GUARD_EXCLUDE_TESTS: 'true',
                        GITHUB_OUTPUT: outputFile,
                    },
                });
                assert.equal(withAllow.status, 0, withAllow.stderr);

                const strictTests = spawnSync(process.execPath, [SCRIPT_PATH, '--root', dir], {
                    encoding: 'utf8',
                    env: {
                        ...process.env,
                        NOTIFICATION_GUARD_ALLOW_PATHS: 'packages/Server/src/custom.ts',
                        NOTIFICATION_GUARD_EXCLUDE_TESTS: 'false',
                    },
                });
                assert.equal(strictTests.status, 1);
                assert.match(strictTests.stderr, /packages\/Server\/src\/unit\.spec\.ts/);
            },
        );
    });

    it('passes on the mj-ci repository itself', () => {
        const res = checkRepo(REPO_ROOT);
        assert.ok(res.filesChecked >= 5, `expected >= 5 scripts checked, got ${res.filesChecked}`);
        assert.deepEqual(res.violations, []);
    });
});
