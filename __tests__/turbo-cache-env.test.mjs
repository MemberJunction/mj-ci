import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../scripts/check-turbo-cache-env.mjs';

describe('check-turbo-cache-env', () => {
    it('returns inactive ok when no token is present (PR path)', () => {
        const v = evaluate({}, true);
        assert.equal(v.ok, true);
        assert.equal(v.state, 'inactive');
    });

    it('fails when token is set without team', () => {
        const v = evaluate({ BIZAPPS_TURBO_TOKEN: 'tok' }, false);
        assert.equal(v.ok, false);
        assert.equal(v.state, 'misconfigured');
    });

    it('fails when signing is required and signature key is missing', () => {
        const v = evaluate({ BIZAPPS_TURBO_TOKEN: 'tok', BIZAPPS_TURBO_TEAM: 'bizapps' }, true);
        assert.equal(v.ok, false);
        assert.equal(v.state, 'misconfigured');
    });

    it('succeeds when token, team, and signature key are all set', () => {
        const v = evaluate(
            { BIZAPPS_TURBO_TOKEN: 'tok', BIZAPPS_TURBO_TEAM: 'bizapps', BIZAPPS_TURBO_SIGNATURE_KEY: 'sig' },
            true,
        );
        assert.equal(v.ok, true);
        assert.equal(v.state, 'active');
    });
});
