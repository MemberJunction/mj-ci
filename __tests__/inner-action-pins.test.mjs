import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { findInnerActionPinViolations, checkWorkflowDir } from '../scripts/check-inner-action-pins.mjs';

const SHA = '3c67e791803355995c2b03f7dd47f45852a45edb';

describe('check-inner-action-pins', () => {
    it('accepts full 40-char lowercase hex SHA refs', () => {
        const wf = `      - uses: MemberJunction/mj-ci/actions/open-app-setup@${SHA} # v1.0.0\n`;
        assert.deepEqual(findInnerActionPinViolations(wf), []);
    });

    it('rejects relative ./ action refs inside reusable workflows', () => {
        const wf = '      - uses: ./actions/open-app-setup\n';
        assert.equal(findInnerActionPinViolations(wf).length, 1);
    });

    it('rejects tag refs for internal actions', () => {
        const wf = '      - uses: MemberJunction/mj-ci/actions/open-app-setup@v1.0.0\n';
        assert.equal(findInnerActionPinViolations(wf).length, 1);
    });

    it('rejects branch refs for internal actions', () => {
        const wf = '      - uses: MemberJunction/mj-ci/actions/turbo-cache-setup@main\n';
        assert.equal(findInnerActionPinViolations(wf).length, 1);
    });

    it('passes on all repository reusable workflows', () => {
        const result = checkWorkflowDir();
        assert.ok(result.filesChecked >= 10, `expected >= 10 reusable workflows, got ${result.filesChecked}`);
        assert.deepEqual(result.violations, []);
    });
});
