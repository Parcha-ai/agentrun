import assert from 'node:assert/strict';
import test from 'node:test';
import { issuePlan } from './audit-issue.mjs';

test('the nightly audit opens one issue for an advisory no exception accepts, rewrites it while one remains, and closes it after', () => {
  const blocking = [{ package: 'ws', severity: 'high' }];
  const report = 'npm audit names 1 advisory.\n\n- ws (high): [GHSA-1111-2222-3333](u) Pong flood, <8.23.0: not accepted\n';
  const opened = issuePlan({ blocking, report, runUrl: 'https://run' });
  assert.equal(opened.action, 'open');
  assert.match(opened.body, /^The nightly release audit \(\[run\]\(https:\/\/run\)\) finds .* in: ws \(high\)\./);
  assert.ok(opened.body.endsWith('- ws (high): [GHSA-1111-2222-3333](u) Pong flood, <8.23.0: not accepted'));
  assert.deepEqual(issuePlan({ blocking, report, open: 7, runUrl: 'https://run' }), { ...opened, action: 'update', number: 7 });
  assert.deepEqual(issuePlan({ blocking: [], report, open: 7, runUrl: 'https://run' }).action, 'close');
  assert.deepEqual(issuePlan({ blocking: [], report }), { action: 'none' });
});
