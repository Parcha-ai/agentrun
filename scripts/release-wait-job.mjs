// The publish job's first wait: the prepare job of the same run built, checked and packed the archives it publishes. The
// publish job needs only the gate, so GitHub asks for the npm-release approval while prepare is still building; once approved,
// publish waits here for prepare, then downloads what it packed. Anything but prepare's success stops publish before it
// publishes anything.
//   node scripts/release-wait-job.mjs <job>   (GITHUB_REPOSITORY, GITHUB_RUN_ID, GH_TOKEN; exits 0 only once <job> succeeded)
import { isMain } from './is-main.mjs';
import { getJson } from './release-ci-gate.mjs';

export const WAIT_BUDGET_MS = 60 * 60_000;
export const POLL_MS = 15_000;

/**
 * Where job `name` stands in a run's jobs (GET .../runs/{id}/jobs?filter=latest, the latest attempt of each): `{ done: false }`
 * while it is not listed or not completed, `{ done: true, pass }` once it is, `pass` only for `success`. A job listed twice by
 * that name counts as unreadable: `{ done: true, pass: false }`, naming both.
 */
export function jobState(answer, name) {
  if (!Array.isArray(answer?.jobs)) return { done: false, line: 'the jobs of this run could not be read yet' };
  const own = answer.jobs.filter(job => job?.name === name);
  if (own.length > 1) return { done: true, pass: false, line: `${own.length} jobs named ${name} in this run: ${own.map(job => job.id).join(', ')}` };
  const [job] = own;
  if (!job) return { done: false, line: `${name} is not listed yet` };
  if (job.status !== 'completed') return { done: false, line: `${name} is ${job.status}` };
  if (job.conclusion === 'success') return { done: true, pass: true, line: `${name} (job ${job.id}) succeeded` };
  return { done: true, pass: false, line: `${name} (job ${job.id}) concluded ${job.conclusion ?? 'with no conclusion'}` };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Polls the run's jobs every `pollMs` until `name` completes or `budgetMs` runs out; returns its `jobState`, or a timeout. */
export async function waitForJob({ repository, runId, name, token, fetchImpl = fetch, wait = sleep, now = Date.now, budgetMs = WAIT_BUDGET_MS, pollMs = POLL_MS, log = () => {} }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(String(repository)) || !/^\d+$/.test(String(runId)) || !name) throw new Error('usage: GITHUB_REPOSITORY, GITHUB_RUN_ID and a job name');
  const start = now();
  let last = '';
  for (;;) {
    const state = jobState(await getJson(`https://api.github.com/repos/${repository}/actions/runs/${runId}/jobs?filter=latest&per_page=100`, { token, fetchImpl, wait }), name);
    if (state.line !== last) log(state.line);
    last = state.line;
    if (state.done) return state;
    if (now() - start >= budgetMs) return { done: true, pass: false, line: `${name} did not finish within ${Math.round(budgetMs / 60_000)} minutes (last: ${state.line})` };
    await wait(pollMs);
  }
}

if (isMain(import.meta)) {
  const { GITHUB_REPOSITORY: repository, GITHUB_RUN_ID: runId, GH_TOKEN: token } = process.env;
  try {
    const state = await waitForJob({ repository, runId, name: process.argv[2], token, log: line => console.log(line) });
    if (!state.pass) { console.error(`::error::${state.line}; nothing was published`); process.exitCode = 1; }
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : 'the jobs of this run could not be read'}; nothing was published`);
    process.exitCode = 1;
  }
}
