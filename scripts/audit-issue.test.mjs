import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { issuePlan, receiptBlocking } from './audit-issue.mjs';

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

test("the nightly audit's packages are the server consumer's and the workflow views' apps', each once", () => {
  const ws = { package: 'ws', severity: 'high' };
  const lucide = { package: 'lucide-react', severity: 'critical' };
  assert.deepEqual(receiptBlocking({ audit: { blocking: [ws] }, workflowUiAudit: { react18: { blocking: [lucide] }, react19: { blocking: [lucide, ws] } } }), [ws, lucide]);
  assert.deepEqual(receiptBlocking({ audit: { blocking: [] } }), []);
  assert.deepEqual(receiptBlocking({}), []);
});

test('the nightly audit runs one at a time in a fixed group, so two runs never both open the issue, and the running one is never cancelled', () => {
  const workflow = parse(readFileSync(new URL('../.github/workflows/release-audit-nightly.yml', import.meta.url), 'utf8'));
  assert.deepEqual(workflow.concurrency, { group: 'release-audit-nightly', 'cancel-in-progress': false });
});
