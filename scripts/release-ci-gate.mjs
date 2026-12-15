// The release's precondition: the tagged commit passed every check main's ruleset requires in the merge queue's run of that
// commit, the run that put it on main. The release trusts that run instead of running the suites again, so anything it cannot
// read as a pass stops the release. A push to main runs no required check (main-check.yml), so no other run can vouch.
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

// The merge queue tests the commit it then puts on main: a group's merge commit is the commit main moves to, so the queue's run
// of a commit main holds is the run main's ruleset required for it to land. Only main's queue counts.
const QUEUE_BRANCH = 'gh-readonly-queue/main/';
const isQueueRun = (run, sha) => run?.head_sha === sha && run?.event === 'merge_group' && typeof run?.head_branch === 'string' && run.head_branch.startsWith(QUEUE_BRANCH);

// One run's verdict: a job named exactly each required check, every one of them `success`, in the run's latest attempt. A run
// still running passes once its required jobs have: the queue merges on them, while jobs main does not require can run on for
// minutes (beta.82's queue run passed verify at 06:09:02, main moved at 06:09:40, and the run finished at 06:10:35).
function runVerdict(run, sha, required, label) {
  const unfinished = run.status !== 'completed';
  const waiting = { pass: false, reason: `${label} on ${sha} is ${run.status}; wait for it to finish` };
  if (!Array.isArray(run.jobs)) return unfinished ? waiting : { pass: false, reason: `the jobs of ${label} could not be read` };
  for (const name of required) if (!run.jobs.some(job => job?.name === name)) return unfinished ? waiting : { pass: false, reason: `${label} has no ${name} job` };
  const red = run.jobs.filter(job => required.includes(job?.name) && job.conclusion !== 'success');
  if (red.length) return { pass: false, reason: `${label}: ${red.map(job => `${job.name} is ${job.conclusion ?? job.status}`).join(', ')}` };
  return { pass: true };
}

/**
 * The verdict on ci.yml's merge-queue runs of one commit, newest first, the newest with the latest attempt of its jobs:
 * `{ pass: true, run, event, checks }` when the newest run of main's queue of exactly `sha` concluded `success` on a job named
 * exactly each of `required` and `onMain` says main holds the commit, or `{ pass: false, reason }` for anything else, input that
 * is not the expected shape included. A pull request's run, a push run, or a run of another commit is never the verdict.
 */
export function ciVerdict(sha, runs, required, { onMain = false } = {}) {
  if (!/^[0-9a-f]{40}$/.test(String(sha))) return { pass: false, reason: `not a commit sha: ${JSON.stringify(sha)}` };
  if (!Array.isArray(required) || !required.length) return { pass: false, reason: 'no required check to hold the run to' };
  if (!Array.isArray(runs)) return { pass: false, reason: 'the CI runs could not be read' };
  const queued = runs.find(run => isQueueRun(run, sha));
  if (!queued) return { pass: false, reason: `ci.yml has no merge-queue run of main's queue for ${sha}` };
  if (onMain !== true) return { pass: false, reason: `ci.yml run ${queued.id}, a merge-queue run of ${sha}, is not on main` };
  const verdict = runVerdict(queued, sha, required, `ci.yml merge-queue run ${queued.id}`);
  return verdict.pass ? { pass: true, run: queued.id, event: 'merge_group', checks: [...required] } : verdict;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * The waits between attempts of a read in a burst of failures, for the cut's and the gate's reads: 5, 10, 20, 40, 60 and 60 s,
 * so 7 attempts and at most 195 s of waiting (each attempt is also cut off at 30 s, so a read gives up within 405 s). A cut
 * failed when GitHub answered 502 to three attempts 10 s apart.
 */
export const BURST = Object.freeze([5_000, 10_000, 20_000, 40_000, 60_000, 60_000]);

// A failure a later attempt can outlast: no answer, too many requests, or a server error.
const transient = status => typeof status !== 'number' || status === 429 || status >= 500;

/**
 * GETs `url` as JSON. A failure that can pass (no answer, a 429 or a 5xx) is tried again after each of `waits` in turn, 10 s
 * and 10 s by default (3 attempts); any other failure gets 3 attempts 10 s apart. With `absent`, a 404 is that value instead
 * of a failure. When the attempts run out, it throws naming the last status.
 */
export async function getJson(url, { token, fetchImpl = fetch, wait = sleep, absent, accept = 'application/vnd.github+json', waits = [10_000, 10_000] } = {}) {
  const headers = { accept, ...(token ? { authorization: `Bearer ${token}` } : {}) };
  for (let attempt = 1; ; attempt += 1) {
    const response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(30_000) }).catch(error => ({ ok: false, status: error.name }));
    if (response.ok) return response.json();
    if (response.status === 404 && absent !== undefined) return absent;
    const next = transient(response.status) ? waits[attempt - 1] : attempt < 3 ? 10_000 : undefined;
    if (next === undefined) {
      const { host, pathname, search } = new URL(url);
      throw new Error(`${host === 'api.github.com' ? 'GitHub' : host} answered ${response.status} for ${pathname.slice(1)}${search}`);
    }
    await wait(next);
  }
}

const api = (path, token, fetchImpl, wait) => getJson(`https://api.github.com/${path}`, { token, fetchImpl, wait, waits: BURST });

/**
 * Whether main holds `sha`, from GET /repos/{repo}/compare/{sha}...main: main is that commit (`identical`) or a descendant of it (`ahead`, which GitHub
 * gives only when main is not behind it). A queue
 * group the queue dropped after its run passed has a commit main never moved to.
 */
export async function onMain({ repository, sha, token, fetchImpl = fetch, wait = sleep }) {
  const compare = await api(`repos/${repository}/compare/${sha}...main`, token, fetchImpl, wait);
  return compare?.status === 'identical' || compare?.status === 'ahead';
}

/**
 * Reads main's required checks, the merge-queue runs of `sha`, the newest one's latest jobs and whether main holds `sha`. Returns
 * `ciVerdict`; a read that fails after its retries throws, and the release stops.
 */
export async function readCiVerdict({ repository, sha, token, fetchImpl = fetch, wait = sleep }) {
  const required = requiredChecks(await api(`repos/${repository}/rules/branches/main`, token, fetchImpl, wait));
  const listing = async (query) => {
    const { workflow_runs: runs } = await api(`repos/${repository}/actions/workflows/ci.yml/runs?${query}`, token, fetchImpl, wait);
    return Array.isArray(runs) ? runs : undefined;
  };
  // GitHub's filtered run listings lag behind the runs: at 16:42Z on 2026-12-02 every filter (head_sha, event, branch, created)
  // still ended at a run of 16:12Z, while the unfiltered listing held one of 16:40Z, and a cut started on its push was refused for a
  // commit whose queue run had passed. A filtered listing without the run is therefore followed by the newest 100 runs (about five
  // hours of them), newest first, kept to the commit's runs of main's queue.
  let runs = await listing(`head_sha=${sha}&event=merge_group&per_page=20`);
  if (runs !== undefined && !runs.some(run => isQueueRun(run, sha))) runs = (await listing('per_page=100'))?.filter(run => isQueueRun(run, sha)) ?? runs;
  const queued = runs?.find(run => isQueueRun(run, sha));
  if (!queued) return ciVerdict(sha, runs, required);
  queued.jobs = (await api(`repos/${repository}/actions/runs/${queued.id}/jobs?filter=latest&per_page=100`, token, fetchImpl, wait)).jobs;
  return ciVerdict(sha, runs, required, { onMain: await onMain({ repository, sha, token, fetchImpl, wait }) });
}

/**
 * The commit whose CI vouches for the tagged commit `sha`: `{ sha, cut: false }` when main is `sha` or ahead of it; `{ sha: <parent>,
 * cut: true }` when `sha` is not on main, has exactly one parent, and main holds that parent: a release cut off main
 * (release-cut.yml), the version bump and the changelog fold as one commit on the main commit CI passed. The cut adds nothing
 * else: release-gated-cut.mjs holds it to the release's own files against that parent. Anything else throws.
 */
export async function gateSubject({ repository, sha, token, fetchImpl = fetch, wait = sleep }) {
  if (await onMain({ repository, sha, token, fetchImpl, wait })) return { sha, cut: false };
  const commit = await api(`repos/${repository}/commits/${sha}`, token, fetchImpl, wait);
  const parents = Array.isArray(commit?.parents) ? commit.parents.map(parent => parent?.sha) : [];
  if (parents.length === 1 && /^[0-9a-f]{40}$/.test(String(parents[0])) && await onMain({ repository, sha: parents[0], token, fetchImpl, wait })) return { sha: parents[0], cut: true };
  throw new Error(`${sha} is not on main, and it is not a release cut of a main commit (one parent, which main holds)`);
}

if (isMain(import.meta)) {
  const { GITHUB_REPOSITORY: repository, GITHUB_SHA: tagged, GH_TOKEN: token } = process.env;
  try {
    const { sha, cut } = await gateSubject({ repository, sha: tagged, token });
    if (cut) console.log(`${tagged} is a release cut off main; its parent ${sha} is the commit CI must have passed`);
    const verdict = await readCiVerdict({ repository, sha, token });
    if (verdict.pass) console.log(`ci.yml run ${verdict.run}, the merge-queue run that put ${sha} on main, passed every required check (${verdict.checks.join(', ')})`);
    else { console.error(`::error::${verdict.reason}`); process.exitCode = 1; }
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : 'the CI verdict could not be read'}`);
    process.exitCode = 1;
  }
}
