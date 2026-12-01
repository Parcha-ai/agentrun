import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ciVerdict, readCiVerdict, requiredChecks } from './release-ci-gate.mjs';

const sha = 'a'.repeat(40);
const required = ['verify', 'lean'];
const job = (name, conclusion = 'success') => ({ name, status: 'completed', conclusion });
const run = (change = {}) => ({ id: 7, head_sha: sha, event: 'push', head_branch: 'main', status: 'completed', jobs: [job('verify'), job('lean'), job('real-chrome', 'failure'), job('phoned', 'failure')], ...change });
// The merge queue's run of the same commit: main's ruleset admitted the commit on it, before ci.yml's push run started.
const queued = (change = {}) => run({ id: 5, event: 'merge_group', head_branch: 'gh-readonly-queue/main/pr-1-' + 'c'.repeat(40), ...change });
// The answer of GET /repos/{repo}/rules/branches/main, as the repository's ruleset gives it.
const rules = (contexts = required) => [
  { type: 'deletion', parameters: null },
  { type: 'pull_request', parameters: { required_approving_review_count: 1 } },
  { type: 'required_status_checks', parameters: { required_status_checks: contexts.map(context => ({ context, integration_id: 15368 })), strict_required_status_checks_policy: false } },
  { type: 'merge_queue', parameters: { merge_method: 'SQUASH' } },
];

test('a push run on main of this exact commit whose every required check passed lets the release go, though jobs that are not required failed', () => {
  assert.deepEqual(ciVerdict(sha, [run()], required), { pass: true, run: 7, event: 'push', checks: ['verify', 'lean'] });
});

test('the merge queue run of a commit on main whose every required check passed lets the release go before the push run ends', () => {
  const pass = { pass: true, run: 5, event: 'merge_group', checks: ['verify', 'lean'] };
  assert.deepEqual(ciVerdict(sha, [queued()], required, { onMain: true }), pass, 'no push run yet');
  assert.deepEqual(ciVerdict(sha, [run({ status: 'in_progress', jobs: undefined }), queued()], required, { onMain: true }), pass, 'the push run still running');
  assert.deepEqual(ciVerdict(sha, [run({ jobs: [job('verify', 'failure'), job('lean')] }), queued()], required, { onMain: true }), pass, 'a flaky push run of the tree the queue passed');
});

test('a merge queue run that is red, missing, unfinished or of a commit main never got does not let the release go on its own', () => {
  const stops = (runs, reason, options) => { const verdict = ciVerdict(sha, runs, required, options); assert.equal(verdict.pass, false); assert.match(verdict.reason, reason); };
  // Red on main: the verdict, though the push run of the same commit is green.
  stops([run(), queued({ jobs: [job('verify', 'failure'), job('lean')] })], /merge queue run 5: verify is failure/, { onMain: true });
  stops([queued({ jobs: [job('verify'), job('lean', 'cancelled')] })], /merge queue run 5: lean is cancelled/, { onMain: true });
  stops([queued({ jobs: [job('lean')] })], /merge queue run 5 has no verify job/, { onMain: true });
  stops([queued({ jobs: undefined })], /jobs of ci.yml merge queue run 5 could not be read/, { onMain: true });
  // A group the queue dropped: its commit never reached main, whatever its run says.
  stops([queued()], /not on main/);
  stops([queued()], /not on main/, { onMain: false });
  stops([queued()], /not on main/, { onMain: 'ahead' });
  stops([queued(), run({ status: 'queued', jobs: undefined })], /not on main; ci.yml push run 7 on a{40} is queued/);
  // Unfinished: the push run decides, and when it has not passed either, both are named.
  stops([queued({ status: 'in_progress', jobs: undefined })], /merge queue run 5 on a{40} is in_progress; wait/, { onMain: true });
  stops([queued({ status: 'in_progress', jobs: undefined }), run({ jobs: [job('verify', 'failure'), job('lean')] })], /in_progress; wait.*; ci.yml push run 7: verify is failure/, { onMain: true });
  // Missing: a run of another commit, or a pull request's, never stands in.
  stops([queued({ head_sha: 'b'.repeat(40) })], /no merge queue run and no push run on main/, { onMain: true });
  stops([queued({ head_branch: 'gh-readonly-queue/other/pr-1-' + 'c'.repeat(40) })], /no merge queue run and no push run/, { onMain: true });
  stops([run({ event: 'pull_request', head_branch: 'feature' })], /no merge queue run and no push run/, { onMain: true });
  assert.deepEqual(ciVerdict(sha, [queued({ status: 'in_progress', jobs: undefined }), run()], required, { onMain: true }), { pass: true, run: 7, event: 'push', checks: ['verify', 'lean'] }, 'an unfinished queue run leaves the push run to decide');
});

test('every check the main ruleset requires is one, lean as well as verify', () => {
  assert.deepEqual(requiredChecks(rules()), ['verify', 'lean']);
  assert.deepEqual(requiredChecks([...rules(['verify']), ...rules(['lean', 'verify'])]), ['verify', 'lean'], 'two rulesets: the union');
  assert.throws(() => requiredChecks(rules([])), /requires no status check/, 'a ruleset that requires nothing is nothing to trust');
  assert.throws(() => requiredChecks([]), /requires no status check/);
  assert.throws(() => requiredChecks({ message: 'Not Found' }), /could not be read/);
});

test('anything that is not a pass of every required check on this commit, reaching main, stops the release', () => {
  const stops = (runs, reason, at = sha, checks = required) => { const verdict = ciVerdict(at, runs, checks); assert.equal(verdict.pass, false); assert.match(verdict.reason, reason); };
  stops([], /no push run on main/);
  stops([run({ head_sha: 'b'.repeat(40) })], /no push run on main/, sha, required);
  stops([run({ event: 'pull_request' })], /no push run on main/);
  stops([run({ head_branch: 'v0.1.0-beta.30' })], /no push run on main/);
  stops([run({ status: 'in_progress', jobs: undefined })], /is in_progress; wait/);
  stops([run({ jobs: undefined })], /could not be read/);
  stops([run({ jobs: 'not a list' })], /could not be read/);
  stops([run({ jobs: [job('lean')] })], /no verify job/);
  stops([run({ jobs: [job('verify')] })], /no lean job/, sha, required);
  stops([run({ jobs: [job('verify', 'failure'), job('lean')] })], /verify is failure/);
  stops([run({ jobs: [job('verify'), job('lean', 'failure')] })], /lean is failure/, sha, required);
  stops([run({ jobs: [job('verify', null), job('lean')] })], /verify is completed/);
  stops([run({ jobs: [job('verify', 'skipped'), job('lean')] })], /verify is skipped/);
  stops([run({ jobs: [job('verify'), job('lean', 'cancelled')] })], /lean is cancelled/);
  // A matrix job named after a required check is not that check.
  stops([run({ jobs: [job('verify (24)'), job('lean')] })], /no verify job/);
  stops([run()], /no required check/, sha, []);
  stops([run()], /no required check/, sha, null);
  stops(undefined, /could not be read/);
  stops({ total_count: '1' }, /could not be read/);
  stops([run()], /not a commit sha/, '');
  stops([run()], /not a commit sha/, 'main');
  stops([run()], /not a commit sha/, 'a'.repeat(10));
  // The newest run is the verdict: an older green run of the same commit does not outvote a red re-run.
  stops([run({ id: 9, jobs: [job('verify', 'failure'), job('lean')] }), run()], /run 9/);
  // An older run of another commit listed first never stands in for this commit's run.
  stops([run({ id: 3, head_sha: 'd'.repeat(40) }), run({ id: 8, status: 'queued', jobs: undefined })], /run 8 on a{40} is queued/);
});

test('the reader reads main\'s required checks, the runs of the exact sha, the newest runs\' latest jobs and whether the sha is on main, retries, and gives up closed after three', async () => {
  const calls = [];
  const answers = (sequence) => async (url) => { calls.push(url); const next = sequence.shift(); return typeof next === 'number' ? { ok: false, status: next } : { ok: true, json: async () => next }; };
  const read = sequence => readCiVerdict({ repository: 'o/r', sha, token: 't', fetchImpl: answers(sequence), wait: async () => {} });
  const listed = { workflow_runs: [run({ jobs: undefined })] };
  assert.deepEqual(await read([rules(), listed, { jobs: run().jobs }]), { pass: true, run: 7, event: 'push', checks: ['verify', 'lean'] });
  assert.match(calls[0], /repos\/o\/r\/rules\/branches\/main$/);
  assert.match(calls[1], /actions\/workflows\/ci\.yml\/runs\?head_sha=a{40}&per_page=/);
  assert.match(calls[2], /actions\/runs\/7\/jobs\?filter=latest/);
  assert.equal(calls.length, 3, 'no queue run listed: main is not compared');
  calls.length = 0;
  assert.deepEqual(await read([rules(), listed, { jobs: [job('verify'), job('lean', 'failure')] }]), { pass: false, reason: 'ci.yml push run 7: lean is failure' });

  // The queue's run, its commit on main (main identical to it, or ahead of it): its jobs are the verdict.
  const both = () => ({ workflow_runs: [run({ status: 'in_progress', jobs: undefined }), queued({ jobs: undefined })] });
  for (const status of ['identical', 'ahead']) {
    calls.length = 0;
    assert.deepEqual(await read([rules(), both(), { status }, { jobs: queued().jobs }]), { pass: true, run: 5, event: 'merge_group', checks: ['verify', 'lean'] }, status);
    assert.match(calls[2], /repos\/o\/r\/compare\/a{40}\.\.\.main$/);
    assert.match(calls[3], /actions\/runs\/5\/jobs\?filter=latest/);
    assert.equal(calls.length, 4, 'the unfinished push run\'s jobs are not read');
  }
  // Main behind or diverged from it: the queue's jobs are never read, and the unfinished push run decides.
  for (const status of ['behind', 'diverged']) {
    calls.length = 0;
    const verdict = await read([rules(), both(), { status }]);
    assert.equal(verdict.pass, false, status);
    assert.match(verdict.reason, /not on main; ci.yml push run 7 on a{40} is in_progress/);
    assert.equal(calls.length, 3);
  }
  calls.length = 0;
  await assert.rejects(read([rules(), both(), 404, 404, 404]), /GitHub answered 404 for repos\/o\/r\/compare/, 'a comparison that cannot be read stops the release');
  calls.length = 0;
  await assert.rejects(read([502, 502, 502]), /GitHub answered 502/);
  assert.equal(calls.length, 3);
});
