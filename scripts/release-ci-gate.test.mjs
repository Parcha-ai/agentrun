import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BURST, ciVerdict, gateSubject, getJson, onMain, readCiVerdict, requiredChecks } from './release-ci-gate.mjs';

const sha = 'a'.repeat(40);
const required = ['verify', 'lean'];
const job = (name, conclusion = 'success') => ({ name, status: 'completed', conclusion });
// The merge queue's run of the commit: the queue tests the commit it then puts on main, so its head_sha is the tag's.
const queued = (change = {}) => ({ id: 5, head_sha: sha, event: 'merge_group', head_branch: 'gh-readonly-queue/main/pr-1-' + 'c'.repeat(40), status: 'completed', jobs: [job('verify'), job('lean'), job('real-chrome', 'failure'), job('phoned', 'failure')], ...change });
// A push run on main of the same commit, as ci.yml ran one before main-check.yml: it never vouches for a release.
const pushed = (change = {}) => queued({ id: 7, event: 'push', head_branch: 'main', ...change });
// The answer of GET /repos/{repo}/rules/branches/main, as the repository's ruleset gives it.
const rules = (contexts = required) => [
  { type: 'deletion', parameters: null },
  { type: 'pull_request', parameters: { required_approving_review_count: 1 } },
  { type: 'required_status_checks', parameters: { required_status_checks: contexts.map(context => ({ context, integration_id: 15368 })), strict_required_status_checks_policy: false } },
  { type: 'merge_queue', parameters: { merge_method: 'SQUASH' } },
];

test('the merge queue\'s run of this exact commit lets the release go once main holds the commit, though jobs main does not require failed', () => {
  const pass = (runs) => assert.deepEqual(ciVerdict(sha, runs, required, { onMain: true }), { pass: true, run: 5, event: 'merge_group', checks: ['verify', 'lean'] });
  pass([queued()]);
  pass([queued(), pushed({ jobs: [job('verify', 'failure'), job('lean')] })]);
  // beta.82's shape: the queue merged on verify and lean while jobs main does not require still ran. The required jobs are the
  // verdict, not the run's status.
  const running = (name) => ({ name, status: 'in_progress', conclusion: null });
  pass([queued({ status: 'in_progress', jobs: [job('verify'), job('lean'), running('real-chrome')] })]);
  const stops = (runs, reason, options = { onMain: true }) => { const verdict = ciVerdict(sha, runs, required, options); assert.equal(verdict.pass, false); assert.match(verdict.reason, reason); };
  stops([queued({ jobs: [job('verify'), job('lean', 'failure')] })], /^ci\.yml merge-queue run 5: lean is failure$/);
  stops([queued({ jobs: [job('lean')] })], /merge-queue run 5 has no verify job/);
  // A required job still running, or not yet created in a run still running, is a wait, never a pass.
  stops([queued({ status: 'in_progress', jobs: [job('verify'), { name: 'lean', status: 'in_progress', conclusion: null }] })], /merge-queue run 5: lean is in_progress/);
  stops([queued({ status: 'in_progress', jobs: [job('lean')] })], /merge-queue run 5 on a{40} is in_progress; wait/);
  // Main must hold the commit: a queue run whose group the queue dropped vouches for nothing.
  stops([queued()], /^ci\.yml run 5, a merge-queue run of a{40}, is not on main$/, { onMain: false });
  stops([queued()], /is not on main/, {});
  // Only main's queue: a queue run for another branch, another commit, or a run named like one is not the verdict.
  stops([queued({ head_branch: 'gh-readonly-queue/release/pr-1-' + 'c'.repeat(40) })], /^ci\.yml has no merge-queue run of main's queue for a{40}$/);
  stops([queued({ head_branch: 'main' })], /no merge-queue run/);
  stops([queued({ head_branch: undefined })], /no merge-queue run/);
  stops([queued({ head_sha: 'b'.repeat(40) })], /no merge-queue run/);
  stops([queued({ event: 'pull_request' })], /no merge-queue run/);
  // A push run on main never vouches, though its required jobs passed: a release needs the run that put the commit on main.
  stops([pushed()], /no merge-queue run/);
  stops([pushed(), queued({ jobs: [job('verify', 'failure'), job('lean')] })], /merge-queue run 5: verify is failure/);
  // The newest queue run is its verdict: an older green re-run does not outvote a newer red one.
  stops([queued({ id: 6, jobs: [job('verify', 'failure'), job('lean')] }), queued()], /merge-queue run 6: verify is failure/);
});

test('main holds a commit when the compare of it with main says main is at it or ahead of it, and only then', async () => {
  const holds = (answer) => onMain({ repository: 'o/r', sha, token: 't', fetchImpl: async () => ({ ok: true, json: async () => answer }), wait: async () => {} });
  assert.equal(await holds({ status: 'identical', ahead_by: 0, behind_by: 0 }), true);
  assert.equal(await holds({ status: 'ahead', ahead_by: 3, behind_by: 0 }), true);
  assert.equal(await holds({ status: 'diverged', ahead_by: 3, behind_by: 1 }), false, 'a dropped queue group');
  assert.equal(await holds({ status: 'behind', ahead_by: 0, behind_by: 1 }), false, 'a commit ahead of main');
  assert.equal(await holds({}), false);
  assert.equal(await holds(null), false);
});

// A fake GitHub that answers `sequence` in order: a number is that status, an Error is a request that got no answer, anything else is the JSON.
const replies = (sequence, calls = []) => async (url) => {
  calls.push(url);
  const next = sequence.shift();
  if (next instanceof Error) throw next;
  return typeof next === 'number' ? { ok: false, status: next } : { ok: true, json: async () => structuredClone(next) };
};
const timedOut = () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
const burst = n => Array(n).fill(502);

test('the cut\'s reads wait out a burst of 5xx answers: 5, 10, 20, 40, 60 and 60 s apart, at most 195 s of waiting over 7 attempts', async () => {
  assert.deepEqual(BURST, [5_000, 10_000, 20_000, 40_000, 60_000, 60_000]);
  assert.equal(BURST.reduce((sum, ms) => sum + ms, 0), 195_000);
  assert.ok(BURST.every(ms => ms <= 60_000));
  // A cut failed on 2026-12-04 because GitHub answered 502 three times, 10 s apart. Six failed answers in a row are waited out now.
  let waited = [];
  const calls = [];
  const wait = async ms => { waited.push(ms); };
  const held = await onMain({ repository: 'o/r', sha, token: 't', fetchImpl: replies([502, 503, 502, 504, 502, 502, { status: 'identical' }], calls), wait });
  assert.equal(held, true);
  assert.equal(calls.length, 7);
  assert.deepEqual(waited, BURST);
  waited = [];
  const verdict = await readCiVerdict({ repository: 'o/r', sha, token: 't', fetchImpl: replies([...burst(6), rules(), { workflow_runs: [queued({ jobs: undefined })] }, { jobs: queued().jobs }, { status: 'identical' }]), wait });
  assert.deepEqual(verdict, { pass: true, run: 5, event: 'merge_group', checks: ['verify', 'lean'] }, 'main\'s required checks read after a burst of six');
  assert.deepEqual(waited, BURST);
  // A 429 and a request that got no answer are part of a burst too.
  waited = [];
  assert.equal(await onMain({ repository: 'o/r', sha, token: 't', fetchImpl: replies([429, timedOut(), 500, timedOut(), 429, 502, { status: 'ahead' }]), wait }), true);
  assert.deepEqual(waited, BURST);
  // A burst that does not end gives up closed after the 7th attempt, naming the last status, having waited 195 s.
  waited = [];
  calls.length = 0;
  await assert.rejects(onMain({ repository: 'o/r', sha, token: 't', fetchImpl: replies(burst(8), calls), wait }), /^Error: GitHub answered 502 for repos\/o\/r\/compare\/a{40}\.\.\.main$/);
  assert.equal(calls.length, 7);
  assert.deepEqual(waited, BURST);
  waited = [];
  await assert.rejects(onMain({ repository: 'o/r', sha, token: 't', fetchImpl: replies([...burst(6), timedOut()]), wait }), /GitHub answered TimeoutError/);
  assert.deepEqual(waited, BURST);
});

test('an answer that is not a burst is asked 3 times, 10 s apart, and other reads keep 3 attempts 10 s apart for any failure', async () => {
  let waited = [];
  const wait = async ms => { waited.push(ms); };
  for (const status of [401, 403, 404, 422]) {
    const calls = [];
    waited = [];
    await assert.rejects(onMain({ repository: 'o/r', sha, token: 't', fetchImpl: replies([status, status, status, { status: 'identical' }], calls), wait }), new RegExp(`GitHub answered ${status}`));
    assert.equal(calls.length, 3, `${status}`);
    assert.deepEqual(waited, [10_000, 10_000], `${status}`);
  }
  // A burst that turns into a refusal stops at the refusal's third attempt.
  waited = [];
  await assert.rejects(onMain({ repository: 'o/r', sha, token: 't', fetchImpl: replies([502, 502, 403, { status: 'identical' }]), wait }), /GitHub answered 403/);
  assert.deepEqual(waited, [5_000, 10_000]);
  // Without `waits`, a read is the one it was: 3 attempts 10 s apart, a burst or not.
  for (const failed of [502, 429, timedOut(), 404]) {
    const calls = [];
    waited = [];
    await assert.rejects(getJson('https://api.github.com/repos/o/r/releases', { fetchImpl: replies([failed, failed, failed, []], calls), wait }), /GitHub answered/);
    assert.equal(calls.length, 3);
    assert.deepEqual(waited, [10_000, 10_000]);
  }
  waited = [];
  assert.deepEqual(await getJson('https://api.github.com/repos/o/r/releases', { fetchImpl: replies([502, 503, [{ id: 1 }]]), wait, waits: BURST }), [{ id: 1 }]);
  assert.deepEqual(waited, [5_000, 10_000]);
});

test('every check the main ruleset requires is one, lean as well as verify', () => {
  assert.deepEqual(requiredChecks(rules()), ['verify', 'lean']);
  assert.deepEqual(requiredChecks([...rules(['verify']), ...rules(['lean', 'verify'])]), ['verify', 'lean'], 'two rulesets: the union');
  assert.throws(() => requiredChecks(rules([])), /requires no status check/, 'a ruleset that requires nothing is nothing to trust');
  assert.throws(() => requiredChecks([]), /requires no status check/);
  assert.throws(() => requiredChecks({ message: 'Not Found' }), /could not be read/);
});

test('anything that is not a pass of every required check on this commit, in main\'s merge queue, stops the release', () => {
  const stops = (runs, reason, at = sha, checks = required, options = { onMain: true }) => { const verdict = ciVerdict(at, runs, checks, options); assert.equal(verdict.pass, false); assert.match(verdict.reason, reason); };
  stops([], /no merge-queue run/);
  stops([queued({ head_sha: 'b'.repeat(40) })], /no merge-queue run/);
  stops([queued({ event: 'pull_request' })], /no merge-queue run/);
  stops([pushed({ head_branch: 'v0.1.0-beta.30' })], /no merge-queue run/);
  stops([queued({ status: 'in_progress', jobs: undefined })], /is in_progress; wait/);
  stops([queued({ jobs: undefined })], /could not be read/);
  stops([queued({ jobs: 'not a list' })], /could not be read/);
  stops([queued({ jobs: [job('lean')] })], /no verify job/);
  stops([queued({ jobs: [job('verify')] })], /no lean job/);
  stops([queued({ jobs: [job('verify', 'failure'), job('lean')] })], /verify is failure/);
  stops([queued({ jobs: [job('verify'), job('lean', 'failure')] })], /lean is failure/);
  stops([queued({ jobs: [job('verify', null), job('lean')] })], /verify is completed/);
  stops([queued({ jobs: [job('verify', 'skipped'), job('lean')] })], /verify is skipped/);
  stops([queued({ jobs: [job('verify'), job('lean', 'cancelled')] })], /lean is cancelled/);
  // A matrix job named after a required check is not that check.
  stops([queued({ jobs: [job('verify (24)'), job('lean')] })], /no verify job/);
  stops([queued()], /no required check/, sha, []);
  stops([queued()], /no required check/, sha, null);
  stops(undefined, /could not be read/);
  stops({ total_count: '1' }, /could not be read/);
  stops([queued()], /not a commit sha/, '');
  stops([queued()], /not a commit sha/, 'main');
  stops([queued()], /not a commit sha/, 'a'.repeat(10));
  // An older run of another commit listed first never stands in for this commit's run.
  stops([queued({ id: 3, head_sha: 'd'.repeat(40) }), queued({ id: 8, status: 'queued', jobs: undefined })], /run 8 on a{40} is queued/);
});

test('the reader reads main\'s required checks, the merge-queue runs of the exact sha, the newest run\'s latest jobs and whether main holds the sha, and gives up closed', async () => {
  const calls = [];
  const answers = (sequence) => async (url) => { calls.push(url); const next = sequence.shift(); return typeof next === 'number' ? { ok: false, status: next } : { ok: true, json: async () => structuredClone(next) }; };
  const read = (sequence) => readCiVerdict({ repository: 'o/r', sha, token: 't', fetchImpl: answers(sequence), wait: async () => {} });
  const listed = { workflow_runs: [queued({ jobs: undefined })] };
  const none = { workflow_runs: [] };
  const green = { pass: true, run: 5, event: 'merge_group', checks: ['verify', 'lean'] };
  assert.deepEqual(await read([rules(), listed, { jobs: queued().jobs }, { status: 'ahead', behind_by: 0 }]), green);
  assert.match(calls[0], /repos\/o\/r\/rules\/branches\/main$/);
  assert.match(calls[1], /actions\/workflows\/ci\.yml\/runs\?head_sha=a{40}&event=merge_group/);
  assert.match(calls[2], /actions\/runs\/5\/jobs\?filter=latest/);
  assert.match(calls[3], /repos\/o\/r\/compare\/a{40}\.\.\.main$/);
  assert.equal(calls.length, 4);
  calls.length = 0;
  assert.deepEqual(await read([rules(), listed, { jobs: [job('verify'), job('lean', 'failure')] }, { status: 'identical' }]), { pass: false, reason: 'ci.yml merge-queue run 5: lean is failure' });
  calls.length = 0;
  // A queue run still running is read too: its required jobs may already have passed.
  assert.deepEqual(await read([rules(), { workflow_runs: [queued({ status: 'in_progress', jobs: undefined })] }, { jobs: [job('verify'), job('lean'), { name: 'real-chrome', status: 'in_progress', conclusion: null }] }, { status: 'identical' }]), green);
  calls.length = 0;
  // A queue commit main does not hold (diverged) vouches for nothing, and no push run is read.
  assert.deepEqual(await read([rules(), listed, { jobs: queued().jobs }, { status: 'diverged', behind_by: 2 }]), { pass: false, reason: `ci.yml run 5, a merge-queue run of ${sha}, is not on main` });
  assert.equal(calls.length, 4);
  calls.length = 0;
  // A read that fails after its retries (the listing, the run's jobs, or the compare) stops the release, naming what failed.
  for (const [failing, at, reason] of [
    ['listing', burst(7), /GitHub answered 502 for .*event=merge_group/],
    ['jobs', [listed, ...burst(7)], /GitHub answered 502 for .*runs\/5\/jobs/],
    ['compare', [listed, { jobs: queued().jobs }, 404, 404, 404], /GitHub answered 404 for repos\/o\/r\/compare\/a{40}\.\.\.main$/],
  ]) {
    await assert.rejects(read([rules(), ...at]), reason, `the queue's ${failing} failed`);
    calls.length = 0;
  }
  // The filtered listings lag behind the runs (a cut refused on 2026-12-02): runs of the commit that only the newest unfiltered
  // runs hold are found there, newest first, and runs of other commits or other events there count for nothing.
  const other = 'd'.repeat(40);
  const recent = { workflow_runs: [queued({ id: 12, head_sha: other }), pushed({ id: 11 }), queued({ id: 10, jobs: undefined }), queued({ id: 6, jobs: undefined })] };
  assert.deepEqual(await read([rules(), none, recent, { jobs: queued().jobs }, { status: 'identical' }]), { ...green, run: 10 });
  assert.match(calls[2], /ci\.yml\/runs\?per_page=100$/);
  assert.match(calls[3], /actions\/runs\/10\/jobs/);
  calls.length = 0;
  // A filtered listing holding only another commit's run has not found this one's.
  assert.deepEqual(await read([rules(), { workflow_runs: [queued({ id: 3, head_sha: other })] }, recent, { jobs: queued().jobs }, { status: 'ahead' }]), { ...green, run: 10 });
  calls.length = 0;
  // A push run of the commit, a pull request's run or another queue's run is not found: the release stops.
  const elsewhere = { workflow_runs: [pushed(), queued({ id: 11, event: 'pull_request', head_branch: 'fix' }), queued({ id: 4, head_branch: 'gh-readonly-queue/release/x' })] };
  assert.deepEqual(await read([rules(), none, elsewhere]), { pass: false, reason: `ci.yml has no merge-queue run of main's queue for ${sha}` });
  assert.equal(calls.length, 3);
  calls.length = 0;
  // An unfiltered listing that is not a list leaves the filtered one's answer; a filtered one that is not a list is unreadable.
  assert.deepEqual(await read([rules(), none, { total_count: 3 }]), { pass: false, reason: `ci.yml has no merge-queue run of main's queue for ${sha}` });
  calls.length = 0;
  assert.deepEqual(await read([rules(), { total_count: 1 }]), { pass: false, reason: 'the CI runs could not be read' });
  assert.equal(calls.length, 2);
  calls.length = 0;
  // A filtered listing that holds the run is the answer: the unfiltered one is not read.
  await read([rules(), listed, { jobs: queued().jobs }, { status: 'identical' }]);
  assert.equal(calls.filter(url => /runs\?per_page=100$/.test(url)).length, 0);
  calls.length = 0;
  // Main's required checks that cannot be read stop the release.
  await assert.rejects(read(burst(7)), /GitHub answered 502/);
  assert.equal(calls.length, 7);
});

test('a tag main has is its own subject; a release cut off main is vouched for by its one parent, when main has that; anything else stops', async () => {
  const parent = 'b'.repeat(40);
  const calls = [];
  const answers = (sequence) => async (url) => { calls.push(url); const next = sequence.shift(); return typeof next === 'number' ? { ok: false, status: next } : { ok: true, json: async () => next }; };
  const subject = sequence => gateSubject({ repository: 'o/r', sha, token: 't', fetchImpl: answers(sequence), wait: async () => {} });
  for (const status of ['identical', 'ahead']) assert.deepEqual(await subject([{ status }]), { sha, cut: false }, status);
  calls.length = 0;
  assert.deepEqual(await subject([{ status: 'diverged' }, { parents: [{ sha: parent }] }, { status: 'ahead' }]), { sha: parent, cut: true });
  assert.match(calls[0], /compare\/a{40}\.\.\.main$/);
  assert.match(calls[1], /repos\/o\/r\/commits\/a{40}$/);
  assert.match(calls[2], /compare\/b{40}\.\.\.main$/);
  await assert.rejects(subject([{ status: 'diverged' }, { parents: [{ sha: parent }] }, { status: 'diverged' }]), /a{40} is not on main, and it is not a release cut of a main commit/, 'a parent main never had');
  await assert.rejects(subject([{ status: 'diverged' }, { parents: [{ sha: parent }, { sha: 'c'.repeat(40) }] }, { status: 'ahead' }]), /not a release cut/, 'a merge is not a cut, though main has its first parent');
  await assert.rejects(subject([{ status: 'behind' }, { parents: [] }]), /not a release cut/, 'nor a root commit');
  await assert.rejects(subject([{ status: 'diverged' }, {}]), /not a release cut/, 'an answer with no parents');
  await assert.rejects(subject([404, 404, 404]), /GitHub answered 404/, 'a comparison that cannot be read stops the release');
});
