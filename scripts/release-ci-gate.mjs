// The release's precondition: the tagged commit passed every check main's ruleset requires when it reached main. The release
// trusts that run instead of running the suites again, so anything it cannot read as a pass stops the release. The merge
// queue's run of the commit is that verdict: main's ruleset admits a commit only when its merge_group run passed, and the
// queue then moves main to that exact commit. ci.yml's push run of the same commit on main runs later, and is read when
// the queue's run cannot be.
//   node scripts/release-ci-gate.mjs   (GITHUB_REPOSITORY, GITHUB_SHA, GH_TOKEN; exits 0 only on a pass)
import { isMain } from './is-main.mjs';

/**
 * The checks main's rulesets require (verify and lean today), from GET /repos/{repo}/rules/branches/main: every
 * required_status_checks rule's contexts, in order, once each. A ruleset that requires none gives a release nothing to trust.
 */
export function requiredChecks(rules) {
  if (!Array.isArray(rules)) throw new Error('the rules of main could not be read');
  const contexts = rules.filter(rule => rule?.type === 'required_status_checks')
    .flatMap(rule => (Array.isArray(rule.parameters?.required_status_checks) ? rule.parameters.required_status_checks : []))
    .map(check => check?.context).filter(context => typeof context === 'string' && context);
  if (!contexts.length) throw new Error('the ruleset of main requires no status check, so no CI run can vouch for a release');
  return [...new Set(contexts)];
}

const QUEUE_BRANCH = 'gh-readonly-queue/main/';

/** A merge queue run for main (event merge_group, on one of the queue's gh-readonly-queue/main/ branches). */
export const isQueueRun = run => run?.event === 'merge_group' && typeof run?.head_branch === 'string' && run.head_branch.startsWith(QUEUE_BRANCH);
/** ci.yml's run of a push to main. */
export const isPushRun = run => run?.event === 'push' && run?.head_branch === 'main';

/** The verdict on one run (`label` names it): every job in `required` present and concluded `success`, on its latest attempt. */
function runVerdict(run, required, label) {
  if (run.status !== 'completed') return { pass: false, reason: `ci.yml ${label} run ${run.id} on ${run.head_sha} is ${run.status}; wait for it to finish` };
  if (!Array.isArray(run.jobs)) return { pass: false, reason: `the jobs of ci.yml ${label} run ${run.id} could not be read` };
  for (const name of required) if (!run.jobs.some(job => job?.name === name)) return { pass: false, reason: `ci.yml ${label} run ${run.id} has no ${name} job` };
  const red = run.jobs.filter(job => required.includes(job?.name) && job.conclusion !== 'success');
  if (red.length) return { pass: false, reason: `ci.yml ${label} run ${run.id}: ${red.map(job => `${job.name} is ${job.conclusion ?? job.status}`).join(', ')}` };
  return { pass: true, run: run.id, event: run.event, checks: [...required] };
}

/**
 * The verdict on ci.yml's runs of one commit, newest first, each with the latest attempt of its jobs: `{ pass: true, run,
 * event, checks }` when the newest run of exactly `sha` of one kind concluded `success` on a job named exactly each of
 * `required`, or `{ pass: false, reason }` for anything else, input that is not the expected shape included.
 *
 * Two kinds count. The merge queue's run (event merge_group on a gh-readonly-queue/main/ branch) counts only when `onMain`
 * is true, the commit being main or under it: a queue run of a group the queue then dropped never reached main. ci.yml's
 * push run on main counts when the queue's run is absent, not on main or not finished; a finished queue run on main is the
 * verdict whatever the push run says. When neither is a pass, both reasons are named. A pull request's run, or a run of
 * another commit, is never the verdict.
 */
export function ciVerdict(sha, runs, required, { onMain = false } = {}) {
  if (!/^[0-9a-f]{40}$/.test(String(sha))) return { pass: false, reason: `not a commit sha: ${JSON.stringify(sha)}` };
  if (!Array.isArray(required) || !required.length) return { pass: false, reason: 'no required check to hold the run to' };
  if (!Array.isArray(runs)) return { pass: false, reason: 'the CI runs could not be read' };
  const own = runs.filter(run => run?.head_sha === sha);
  const queue = own.find(isQueueRun);
  const push = own.find(isPushRun);
  const reasons = [];
  if (queue && onMain !== true) reasons.push(`merge queue run ${queue.id} is of ${sha}, which is not on main`);
  else if (queue) {
    const verdict = runVerdict(queue, required, 'merge queue');
    // A finished queue run that is not a pass is the verdict: main's ruleset held the commit to it, and a green push run
    // of the same commit does not outvote it.
    if (verdict.pass || queue.status === 'completed') return verdict;
    reasons.push(verdict.reason);
  }
  if (push) {
    const verdict = runVerdict(push, required, 'push');
    if (verdict.pass) return verdict;
    reasons.push(verdict.reason);
  }
  if (!queue && !push) return { pass: false, reason: `ci.yml has no merge queue run and no push run on main for ${sha}` };
  return { pass: false, reason: reasons.join('; ') };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * GETs `url` as JSON, three attempts 10 s apart; a request that never got an answer counts as a failed attempt. With `absent`,
 * a 404 is that value instead of a failure. Anything else that is not a 2xx throws, naming the status.
 */
export async function getJson(url, { token, fetchImpl = fetch, wait = sleep, absent, accept = 'application/vnd.github+json' } = {}) {
  const headers = { accept, ...(token ? { authorization: `Bearer ${token}` } : {}) };
  for (let attempt = 1; ; attempt += 1) {
    const response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(30_000) }).catch(error => ({ ok: false, status: error.name }));
    if (response.ok) return response.json();
    if (response.status === 404 && absent !== undefined) return absent;
    if (attempt === 3) {
      const { host, pathname, search } = new URL(url);
      throw new Error(`${host === 'api.github.com' ? 'GitHub' : host} answered ${response.status} for ${pathname.slice(1)}${search}`);
    }
    await wait(10_000);
  }
}

const api = (path, token, fetchImpl, wait) => getJson(`https://api.github.com/${path}`, { token, fetchImpl, wait });

/**
 * Whether `sha` is main or a commit under it: GitHub's comparison of `sha` with main is identical, or main is ahead of it.
 * A commit main has moved past still counts; one main never contained (behind or diverged) does not.
 */
export async function onMain({ repository, sha, token, fetchImpl = fetch, wait = sleep }) {
  const comparison = await api(`repos/${repository}/compare/${sha}...main`, token, fetchImpl, wait);
  return comparison?.status === 'identical' || comparison?.status === 'ahead';
}

/**
 * Reads main's required checks, ci.yml's runs of `sha` and the latest attempt of the jobs of the newest merge queue run and
 * push run on main, and whether `sha` is on main when a queue run is read, then returns `ciVerdict`.
 */
export async function readCiVerdict({ repository, sha, token, fetchImpl = fetch, wait = sleep }) {
  const required = requiredChecks(await api(`repos/${repository}/rules/branches/main`, token, fetchImpl, wait));
  const { workflow_runs: runs } = await api(`repos/${repository}/actions/workflows/ci.yml/runs?head_sha=${sha}&per_page=30`, token, fetchImpl, wait);
  const own = Array.isArray(runs) ? runs.filter(run => run?.head_sha === sha) : [];
  const queue = own.find(isQueueRun);
  const contained = queue ? await onMain({ repository, sha, token, fetchImpl, wait }) : false;
  for (const run of [contained ? queue : undefined, own.find(isPushRun)]) {
    if (run?.status === 'completed') run.jobs = (await api(`repos/${repository}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`, token, fetchImpl, wait)).jobs;
  }
  return ciVerdict(sha, runs, required, { onMain: contained });
}

if (isMain(import.meta)) {
  const { GITHUB_REPOSITORY: repository, GITHUB_SHA: sha, GH_TOKEN: token } = process.env;
  try {
    const verdict = await readCiVerdict({ repository, sha, token });
    if (verdict.pass) console.log(`ci.yml run ${verdict.run}, the ${verdict.event === 'merge_group' ? 'merge queue run' : 'push run on main'} of ${sha}, passed every required check (${verdict.checks.join(', ')})`);
    else { console.error(`::error::${verdict.reason}`); process.exitCode = 1; }
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : 'the CI verdict could not be read'}`);
    process.exitCode = 1;
  }
}
