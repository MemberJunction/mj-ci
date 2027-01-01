import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    findAppKeyViolations,
    findDevAuthConfigViolations,
    checkRepo,
} from '../scripts/check-app-key-isolation.mjs';

describe('check-app-key-isolation', () => {
    it('flags APP_PRIVATE_KEY in backport, open-app-setup, and PR workflows', () => {
        assert.equal(findAppKeyViolations('.github/workflows/reusable-backport.yml', 'private-key: ${{ secrets.APP_PRIVATE_KEY }}').length, 1);
        assert.equal(findAppKeyViolations('.github/workflows/reusable-user-notifications-guard.yml', 'K: ${{ secrets.APP_PRIVATE_KEY }}').length, 1);
        assert.equal(findAppKeyViolations('actions/open-app-setup/action.yml', '# never use APP_PRIVATE_KEY').length, 1);
        assert.equal(findAppKeyViolations('actions/user-notifications-direct-write-guard/action.yml', '# never use APP_PRIVATE_KEY').length, 1);
        assert.equal(
            findAppKeyViolations('.github/workflows/pr.yml', 'on:\n  pull_request:\njobs:\n  x:\n    env:\n      K: ${{ secrets.APP_PRIVATE_KEY }}').length,
            1,
        );
    });

    it('allows APP_PRIVATE_KEY in trusted non-PR release workflow reusable-version.yml', () => {
        assert.deepEqual(
            findAppKeyViolations('.github/workflows/reusable-version.yml', 'on:\n  workflow_call:\nsecrets:\n  APP_PRIVATE_KEY:\n'),
            [],
        );
    });

    it('flags MJ_DEV_AUTH_ENABLED=true in deployable configs', () => {
        assert.equal(findDevAuthConfigViolations('Dockerfile', 'ENV MJ_DEV_AUTH_ENABLED=true').length, 1);
        assert.equal(findDevAuthConfigViolations('docker-compose.prod.yml', '      MJ_DEV_AUTH_ENABLED: "true"').length, 1);
        assert.equal(findDevAuthConfigViolations('k8s/deployment.yaml', 'value: MJ_DEV_AUTH_ENABLED=1').length, 1);
        assert.equal(findDevAuthConfigViolations('Dockerfile', '# MJ_DEV_AUTH_ENABLED=true').length, 0);
    });

    it('passes on the entire mj-ci repository', () => {
        const result = checkRepo();
        assert.ok(result.filesChecked >= 12);
        assert.deepEqual(result.violations, []);
    });
});
