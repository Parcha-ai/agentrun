// Files the nightly release audit's findings in one GitHub issue, so a new advisory is seen the morning after it is published
// without turning a run red. Reads the gate's receipt (.release/verification.json, audit.blocking and workflowUiAudit's: the high or critical
// packages no exception accepts) and its report (.release/audit-advisories.md). With such a package it opens the issue, or
// rewrites the open one; with none it closes the open one. One issue, found by its title.
//   GH_TOKEN=... node scripts/audit-issue.mjs --run-url <the run's URL>
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isMain } from './is-main.mjs';

export const ISSUE_TITLE = 'Dependency advisories: the nightly release audit';

/** The receipt's high or critical packages that no exception accepts: the server consumer's (audit.blocking), then those only
 *  the workflow views' React apps add (workflowUiAudit.<app>.blocking), each package once. */
export function receiptBlocking(receipt) {
  const all = [...(receipt.audit?.blocking ?? []), ...Object.values(receipt.workflowUiAudit ?? {}).flatMap(app => app.blocking ?? [])];
  return all.filter((entry, index) => all.findIndex(other => other.package === entry.package) === index);
}

/** What to do with the issue: `{ action: 'open' | 'update' | 'close' | 'none', number?, body? }`. `open` is the open issue's
 *  number, or undefined; `blocking` the receipt's audit.blocking; `report` the gate's audit-advisories.md. */
export function issuePlan({ blocking = [], report = '', open, runUrl = '' }) {
  if (!blocking.length) return open === undefined ? { action: 'none' } : { action: 'close', number: open, body: `The nightly release audit ([run](${runUrl})) finds no high or critical advisory beyond the accepted exceptions.` };
  const body = [
    `The nightly release audit ([run](${runUrl})) finds high or critical advisories that no exception in scripts/audit-exceptions.mjs accepts, in: ${blocking.map(entry => `${entry.package} (${entry.severity})`).join(', ')}.`,
    'They block only a pull request that changes the dependencies (a package.json, pnpm-lock.yaml or pnpm-workspace.yaml); main, other pull requests and the release report them. Fix the dependency, or accept the advisory with a scoped, expiring exception and its reason.',
    '',
    report.trim(),
  ].join('\n');
  return open === undefined ? { action: 'open', body } : { action: 'update', number: open, body };
}

if (isMain(import.meta)) {
  const args = process.argv.slice(2);
  const runUrl = args[args.indexOf('--run-url') + 1] ?? '';
  const release = join(process.cwd(), '.release');
  const receipt = JSON.parse(readFileSync(join(release, 'verification.json'), 'utf8'));
  const report = readFileSync(join(release, 'audit-advisories.md'), 'utf8');
  const gh = (...rest) => execFileSync('gh', rest, { encoding: 'utf8' });
  const found = JSON.parse(gh('issue', 'list', '--state', 'open', '--search', `in:title "${ISSUE_TITLE}"`, '--json', 'number,title', '--limit', '20'))
    .filter(issue => issue.title === ISSUE_TITLE).map(issue => issue.number).sort((a, b) => a - b);
  const plan = issuePlan({ blocking: receiptBlocking(receipt), report, open: found[0], runUrl });
  if (plan.action === 'open') console.log(gh('issue', 'create', '--title', ISSUE_TITLE, '--body', plan.body).trim());
  if (plan.action === 'update') gh('issue', 'edit', String(plan.number), '--body', plan.body);
  if (plan.action === 'close') gh('issue', 'close', String(plan.number), '--comment', plan.body);
  console.log(`The advisories issue: ${plan.action}${plan.number ? ` #${plan.number}` : ''}`);
}
