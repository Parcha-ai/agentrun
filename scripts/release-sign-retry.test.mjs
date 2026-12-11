// A merge queue run of release-archives.yml that failed only at its sign jobs' attestation step has those jobs re-run once
// (release-sign-retry.yml); any other failure, a later attempt, or a run of anything else is never re-run.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import { CUTS, queueBundles } from './release-prebuilt.mjs';

const read = name => readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8');
const retry = parse(read('release-sign-retry.yml'));
const archives = parse(read('release-archives.yml'));
const [job] = Object.values(retry.jobs);
const [step] = job.steps;

test('it runs when release-archives.yml completes, by the name that workflow declares, with no permission at the workflow level', () => {
  assert.deepEqual(Object.keys(retry.on), ['workflow_run']);
  assert.deepEqual(retry.on.workflow_run.types, ['completed']);
  assert.deepEqual(retry.on.workflow_run.workflows, [archives.name]);
  assert.deepEqual(retry.permissions, {});
});

// The job's `if`, read as GitHub reads it (==, && over the event; a missing property reads null), for one workflow_run event.
const runsFor = (run, repository = 'Parcha-ai/agentrun') => {
  const expr = job.if.replace(/==/g, '===').replace(/\bgithub(?:\.[a-z_]+)+/g, path => path.replace(/\./g, '?.'));
  return new Function('github', `return (${expr});`)({ repository, event: { workflow_run: run } });
};
const own = { full_name: 'Parcha-ai/agentrun' };
const queueRun = { path: '.github/workflows/release-archives.yml', event: 'merge_group', head_repository: own, run_attempt: 1, conclusion: 'failure' };

test('it runs for a failed first attempt of release-archives.yml in this repository\'s merge queue, and nothing else', () => {
  assert.equal(Object.keys(retry.jobs).length, 1);
  assert.equal(runsFor(queueRun), true);
  const never = {
    'a second attempt (the re-run itself)': { ...queueRun, run_attempt: 2 },
    'a run that passed': { ...queueRun, conclusion: 'success' },
    'a cancelled run': { ...queueRun, conclusion: 'cancelled' },
    'a run that timed out': { ...queueRun, conclusion: 'timed_out' },
    'another workflow\'s queue run': { ...queueRun, path: '.github/workflows/ci.yml' },
    'the release': { ...queueRun, path: '.github/workflows/release.yml', event: 'workflow_dispatch' },
    'a pull request': { ...queueRun, event: 'pull_request' },
    'a push': { ...queueRun, event: 'push' },
    'a dispatch': { ...queueRun, event: 'workflow_dispatch' },
    'a fork\'s run': { ...queueRun, head_repository: { full_name: 'someone/agentrun' } },
    'a run with no head repository': { ...queueRun, head_repository: null },
  };
  for (const [what, run] of Object.entries(never)) assert.equal(runsFor(run), false, `never: ${what}`);
  assert.equal(runsFor(queueRun, 'someone/agentrun'), false, 'in this repository alone');
});

test('one step, the gh CLI on the runner with actions: write alone, nothing spliced into its script, ending in one re-run of the failed jobs', () => {
  assert.deepEqual(job.permissions, { actions: 'write' });
  assert.equal(job['runs-on'], archives.jobs['release-sign']['runs-on'], 'a GitHub-hosted runner, as release-sign\'s');
  assert.ok(job['timeout-minutes'] <= 5);
  assert.equal(job.steps.length, 1);
  assert.equal(step.uses, undefined, 'no action, no checkout');
  assert.doesNotMatch(step.run, /\$\{\{/);
  assert.deepEqual(Object.keys(step.env).sort(), ['ATTEST_STEP', 'GH_REPO', 'GH_TOKEN', 'RUN_ID', 'SIGN_JOBS']);
  assert.equal(step.env.GH_TOKEN, '${{ github.token }}');
  assert.equal(step.env.GH_REPO, '${{ github.repository }}');
  assert.equal(step.env.RUN_ID, '${{ github.event.workflow_run.id }}');
  assert.equal(step.run.trim().split('\n').at(-1), 'gh run rerun "$RUN_ID" --failed');
  assert.equal(step.run.match(/gh run rerun/g).length, 1);
  assert.match(step.run, /actions\/runs\/\$RUN_ID\/attempts\/1\/jobs/, 'the first attempt\'s jobs, whatever attempt is the latest');
});

test('the sign jobs it names are release-archives.yml\'s sign jobs, the ones holding an OIDC token, and nothing needs them', () => {
  const sign = new RegExp(step.env.SIGN_JOBS);
  const names = Object.keys(archives.jobs);
  const signing = names.filter(name => archives.jobs[name].permissions?.['id-token'] === 'write');
  assert.deepEqual(names.filter(name => sign.test(name)).sort(), signing.sort());
  assert.deepEqual(signing.sort(), CUTS.map(cut => cut.sign).sort(), 'the sign job of each cut release-prebuilt.mjs reads');
  // `--failed` re-runs the failed jobs and the jobs that need them: none needs a sign job, so the sign jobs alone run again.
  for (const name of names) assert.equal([archives.jobs[name].needs ?? []].flat().some(dep => sign.test(dep)), false, `${name} needs no sign job`);
  // GitHub names a step with no name `Run <uses>`: ATTEST_STEP is the start of each sign job's attestation step's name.
  for (const name of signing) {
    const attest = archives.jobs[name].steps.filter(each => (each.uses ?? '').startsWith('actions/attest-build-provenance@'));
    assert.equal(attest.length, 1, name);
    assert.equal(attest[0].name, undefined, `${name}'s attestation step has no name of its own`);
    assert.ok(`Run ${attest[0].uses}`.startsWith(step.env.ATTEST_STEP), name);
  }
});

test('release-prebuilt takes an attestation a re-run made: any attempt of the queue run', async () => {
  const bundleOf = invocationId => ({ dsseEnvelope: { payload: Buffer.from(JSON.stringify({ predicate: { runDetails: { metadata: { invocationId } } } })).toString('base64') } });
  const own = bundleOf('https://github.com/Parcha-ai/agentrun/actions/runs/7/attempts/2');
  const other = bundleOf('https://github.com/Parcha-ai/agentrun/actions/runs/8/attempts/1');
  const api = async () => ({ attestations: [{ bundle: other }, { bundle: own }] });
  assert.deepEqual(await queueBundles({ repository: 'Parcha-ai/agentrun', run: 7, digest: 'a'.repeat(64), api }), [own]);
});

// A fake gh on PATH: `gh api` answers archives-run.txt for the run and jobs.json for its jobs (either may fail), and `gh run rerun` is
// recorded; anything else exits 9.
const runStep = ({ run = {}, jobs, runFails = false, jobsFails = false, runId = '7' }) => {
  const dir = mkdtempSync(join(tmpdir(), 'release-sign-retry-'));
  try {
    writeFileSync(join(dir, 'archives-run.txt'), JSON.stringify({ ...queueRun, status: 'completed', ...run }));
    writeFileSync(join(dir, 'jobs.json'), JSON.stringify({ jobs }));
    writeFileSync(join(dir, 'gh'), `#!/bin/bash
echo "$*" >> "$FAKE_DIR/all"
if [ "$1" = api ]; then
  case "$2" in
    */attempts/1/jobs*) ${jobsFails ? 'echo "HTTP 502" >&2; exit 1' : 'cat "$FAKE_DIR/jobs.json"'} ;;
    */jobs*) exit 9 ;;
    *) ${runFails ? 'echo "HTTP 502" >&2; exit 1' : 'cat "$FAKE_DIR/archives-run.txt"'} ;;
  esac
elif [ "$1" = run ] && [ "$2" = rerun ]; then echo "$*" >> "$FAKE_DIR/calls"
else exit 9; fi
`, { mode: 0o755 });
    writeFileSync(join(dir, 'step.sh'), step.run);
    const env = { ...process.env, ...step.env, GH_TOKEN: 'x', GH_REPO: 'Parcha-ai/agentrun', RUN_ID: runId, PATH: `${dir}:${process.env.PATH}`, FAKE_DIR: dir };
    const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', join(dir, 'step.sh')], { env, encoding: 'utf8', timeout: 30_000 });
    const calls = existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8') : '';
    return { ...result, calls };
  } finally { rmSync(dir, { recursive: true, force: true }); }
};
const ATTEST = 'Run actions/attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8';
const DOWNLOAD = 'Run actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093';
const ok = name => ({ name, conclusion: 'success', steps: [{ name: 'Set up job', conclusion: 'success' }] });
const skipped = name => ({ name, conclusion: 'skipped', steps: [] });
const failedAt = (name, at) => ({ name, conclusion: 'failure', steps: [{ name: 'Set up job', conclusion: 'success' }, { name: DOWNLOAD, conclusion: at === DOWNLOAD ? 'failure' : 'success' }, ...(at === DOWNLOAD ? [{ name: ATTEST, conclusion: 'skipped' }] : [{ name: ATTEST, conclusion: 'failure' }])] });
// beta.597's queue run: the first cut packed, signed (Rekor 502) and smoked; the other cuts skipped.
const run597 = () => [ok('release-archives'), failedAt('release-sign', ATTEST), ok('release-smoke'), ...['alone', 'after'].flatMap(cut => [skipped(`release-archives-${cut}`), skipped(`release-sign-${cut}`), skipped(`release-smoke-${cut}`)])];

test('a run that failed only at its sign jobs\' attestation step has them re-run, once', () => {
  const one = runStep({ jobs: run597() });
  assert.equal(one.status, 0, one.stderr);
  assert.equal(one.calls, 'run rerun 7 --failed\n');
  const all = runStep({ jobs: ['', '-alone', '-after'].flatMap(cut => [ok(`release-archives${cut}`), failedAt(`release-sign${cut}`, ATTEST), ok(`release-smoke${cut}`)]) });
  assert.equal(all.status, 0, all.stderr);
  assert.equal(all.calls, 'run rerun 7 --failed\n', 'every cut\'s sign job, in one re-run');
});

test('anything else is not re-run, and the job still passes', () => {
  const jobs = run597();
  const replace = (name, by) => jobs.map(each => (each.name === name ? by : each));
  const never = {
    'a sign job that failed at its download': { jobs: replace('release-sign', failedAt('release-sign', DOWNLOAD)) },
    'a sign job whose download failed as well as its attestation': { jobs: replace('release-sign', { name: 'release-sign', conclusion: 'failure', steps: [{ name: DOWNLOAD, conclusion: 'failure' }, { name: ATTEST, conclusion: 'failure' }] }) },
    'a sign job failed with no failed step': { jobs: replace('release-sign', { name: 'release-sign', conclusion: 'failure', steps: [{ name: ATTEST, conclusion: 'success' }] }) },
    'a sign job that timed out': { jobs: replace('release-sign', { ...failedAt('release-sign', ATTEST), conclusion: 'timed_out' }) },
    'a sign job cancelled': { jobs: replace('release-sign', { ...failedAt('release-sign', ATTEST), conclusion: 'cancelled' }) },
    'a smoke that failed too': { jobs: replace('release-smoke', { name: 'release-smoke', conclusion: 'failure', steps: [{ name: 'Run pnpm run smoke', conclusion: 'failure' }] }) },
    'a pack job that failed': { jobs: [{ name: 'release-archives', conclusion: 'failure', steps: [{ name: 'Run pnpm run build', conclusion: 'failure' }] }, skipped('release-sign'), skipped('release-smoke')] },
    'no failed job': { jobs: jobs.map(each => (each.conclusion === 'failure' ? ok(each.name) : each)) },
    'no jobs': { jobs: [] },
    'jobs that cannot be read': { jobsFails: true, jobs },
    'a run that cannot be read': { runFails: true, jobs },
    'a second attempt, as read': { run: { run_attempt: 2 }, jobs },
    'a run still going, as read': { run: { status: 'in_progress', conclusion: null }, jobs },
    'a run that passed, as read': { run: { conclusion: 'success' }, jobs },
    'a run of another workflow, as read': { run: { path: '.github/workflows/ci.yml' }, jobs },
    'a run that is not the merge queue\'s, as read': { run: { event: 'push' }, jobs },
    'a fork\'s run, as read': { run: { head_repository: { full_name: 'someone/agentrun' } }, jobs },
    'a run id that is not a number': { runId: '7; echo', jobs },
  };
  for (const [what, input] of Object.entries(never)) {
    const result = runStep(input);
    assert.equal(result.status, 0, `${what}: ${result.stderr}`);
    assert.equal(result.calls, '', `not re-run: ${what}`);
    assert.match(result.stdout, /::notice::not re-run/, what);
  }
});
