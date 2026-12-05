import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BURST, ciVerdict, gateSubject, getJson, onMain, readCiVerdict, requiredChecks } from './release-ci-gate.mjs';

const sha = 'a'.repeat(40);
const required = ['verify', 'lean'];
const job = (name, conclusion = 'success') => ({ name, status: 'completed', conclusion });
const run = (change = {}) => ({ id: 7, head_sha: sha, event: 'push', head_branch: 'main', status: 'completed', jobs: [job('verify'), job('lean'), job('real-chrome', 'failure'), job('phoned', 'failure')], ...change });
// The merge queue's run of the same commit: the queue tests the commit it then puts on main, so its head_sha is the tag's.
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

test('the merge queue\'s run of this exact commit lets the release go once main holds the commit, without waiting for the push run', () => {
  const pass = (runs, run, event) => assert.deepEqual(ciVerdict(sha, runs, required, { onMain: true }), { pass: true, run, event, checks: ['verify', 'lean'] });
  pass([queued()], 5, 'merge_group');
  pass([queued(), run({ status: 'in_progress', jobs: undefined })], 5, 'merge_group');
  pass([queued(), run({ jobs: [job('verify', 'failure'), job('lean')] })], 5, 'merge_group');
  // beta.82's shape: the queue merged on verify and lean while jobs main does not require still ran, and the push run had
  // only started. The required jobs are the verdict, not the run's status.
  const running = (name) => ({ name, status: 'in_progress', conclusion: null });
  pass([queued({ status: 'in_progress', jobs: [job('verify'), job('lean'), running('real-chrome')] }), run({ status: 'in_progress', jobs: undefined })], 5, 'merge_group');
  pass([run({ status: 'in_progress', jobs: [job('verify'), job('lean'), running('real-chrome')] })], 7, 'push');
  // The push run stays the fallback: a red, unfinished or unreadable queue run leaves the verdict to it.
  pass([queued({ jobs: [job('verify', 'failure'), job('lean')] }), run()], 7, 'push');
  pass([queued({ status: 'in_progress', jobs: undefined }), run()], 7, 'push');
  pass([queued({ jobs: undefined }), run()], 7, 'push');
  const stops = (runs, reason, options = { onMain: true }) => { const verdict = ciVerdict(sha, runs, required, options); assert.equal(verdict.pass, false); assert.match(verdict.reason, reason); };
  // Both runs are named when neither passes.
  stops([queued({ jobs: [job('verify'), job('lean', 'failure')] })], /merge-queue run 5: lean is failure; ci\.yml has no push run on main/);
  stops([queued({ jobs: [job('verify'), job('lean', 'failure')] }), run({ status: 'queued', jobs: undefined })], /merge-queue run 5: lean is failure; ci\.yml run 7 on a{40} is queued/);
  stops([queued({ jobs: [job('lean')] })], /merge-queue run 5 has no verify job/);
  // A required job still running, or not yet created in a run still running, is a wait, never a pass.
  stops([queued({ status: 'in_progress', jobs: [job('verify'), { name: 'lean', status: 'in_progress', conclusion: null }] })], /merge-queue run 5: lean is in_progress; ci\.yml has no push run/);
  stops([queued({ status: 'in_progress', jobs: [job('lean')] })], /merge-queue run 5 on a{40} is in_progress; wait/);
  // Main must hold the commit: a queue run whose group the queue dropped vouches for nothing.
  stops([queued()], /ci\.yml run 5, a merge-queue run of a{40}, is not on main; ci\.yml has no push run on main/, { onMain: false });
  stops([queued()], /no push run on main/, {});
  // Only main's queue: a queue run for another branch, another commit, or a run named like one is not the verdict.
  stops([queued({ head_branch: 'gh-readonly-queue/release/pr-1-' + 'c'.repeat(40) })], /^ci\.yml has no push run on main/);
  stops([queued({ head_branch: 'main' })], /^ci\.yml has no push run on main/);
  stops([queued({ head_branch: undefined })], /^ci\.yml has no push run on main/);
  stops([queued({ head_sha: 'b'.repeat(40) })], /^ci\.yml has no push run on main/);
  stops([queued({ event: 'pull_request' })], /^ci\.yml has no push run on main/);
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
  const verdict = await readCiVerdict({ repository: 'o/r', sha, token: 't', fetchImpl: replies([...burst(6), rules(), { workflow_runs: [] }, { workflow_runs: [] }, { workflow_runs: [run({ jobs: undefined })] }, { jobs: run().jobs }]), wait });
  assert.deepEqual(verdict, { pass: true, run: 7, event: 'push', checks: ['verify', 'lean'] }, 'main\'s required checks read after a burst of six');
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

test('anything that is not a pass of every required check on this commit, pushed to main, stops the release', () => {
  const stops = (runs, reason, at = sha, checks = required, options = {}) => { const verdict = ciVerdict(at, runs, checks, options); assert.equal(verdict.pass, false); assert.match(verdict.reason, reason); };
  stops([], /no push run on main/);
  stops([run({ head_sha: 'b'.repeat(40) })], /no push run on main/, sha, required);
  // A merge-queue run of this commit vouches only for a commit main holds: one the queue dropped never reached main.
  stops([queued()], /no push run on main/);
  stops([queued()], /not on main/, sha, required, { onMain: false });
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

test('the reader reads main\'s required checks, the push runs of the exact sha and the newest run\'s latest jobs, retries, and gives up closed after a burst', async () => {
  const calls = [];
  const answers = (sequence) => async (url) => { calls.push(url); const next = sequence.shift(); return typeof next === 'number' ? { ok: false, status: next } : { ok: true, json: async () => structuredClone(next) }; };
  const listed = { workflow_runs: [run({ jobs: undefined })] };
  const none = { workflow_runs: [] };
  const verdict = await readCiVerdict({ repository: 'o/r', sha, token: 't', fetchImpl: answers([rules(), none, none, listed, { jobs: run().jobs }]), wait: async () => {} });
  assert.deepEqual(verdict, { pass: true, run: 7, event: 'push', checks: ['verify', 'lean'] });
  assert.match(calls[0], /repos\/o\/r\/rules\/branches\/main$/);
  assert.match(calls[1], /actions\/workflows\/ci\.yml\/runs\?head_sha=a{40}&event=merge_group/);
  assert.match(calls[2], /actions\/workflows\/ci\.yml\/runs\?per_page=100$/);
  assert.match(calls[3], /actions\/workflows\/ci\.yml\/runs\?head_sha=a{40}&event=push&branch=main/);
  assert.match(calls[4], /actions\/runs\/7\/jobs\?filter=latest/);
  assert.equal(calls.length, 5);
  calls.length = 0;
  const red = await readCiVerdict({ repository: 'o/r', sha, token: 't', fetchImpl: answers([rules(), none, none, listed, { jobs: [job('verify'), job('lean', 'failure')] }]), wait: async () => {} });
  assert.deepEqual(red, { pass: false, reason: 'ci.yml run 7: lean is failure' });
  calls.length = 0;
  // The queue's run of the commit, on main: no push run is read at all.
  const viaQueue = await readCiVerdict({ repository: 'o/r', sha, token: 't', fetchImpl: answers([rules(), { workflow_runs: [queued({ jobs: undefined })] }, { jobs: run().jobs }, { status: 'ahead', behind_by: 0 }]), wait: async () => {} });
  assert.deepEqual(viaQueue, { pass: true, run: 5, event: 'merge_group', checks: ['verify', 'lean'] });
  assert.match(calls[1], /actions\/workflows\/ci\.yml\/runs\?head_sha=a{40}&event=merge_group/);
  assert.match(calls[2], /actions\/runs\/5\/jobs\?filter=latest/);
  assert.match(calls[3], /repos\/o\/r\/compare\/a{40}\.\.\.main$/);
  assert.equal(calls.length, 4);
  calls.length = 0;
  // A queue run still running is read too: its required jobs may already have passed.
  const early = await readCiVerdict({ repository: 'o/r', sha, token: 't', fetchImpl: answers([rules(), { workflow_runs: [queued({ status: 'in_progress', jobs: undefined })] }, { jobs: [job('verify'), job('lean'), { name: 'real-chrome', status: 'in_progress', conclusion: null }] }, { status: 'identical' }]), wait: async () => {} });
  assert.deepEqual(early, { pass: true, run: 5, event: 'merge_group', checks: ['verify', 'lean'] });
  calls.length = 0;
  // A queue commit main does not hold (diverged) falls back to the push run.
  const dropped = await readCiVerdict({ repository: 'o/r', sha, token: 't', fetchImpl: answers([rules(), { workflow_runs: [queued({ jobs: undefined })] }, { jobs: run().jobs }, { status: 'diverged', behind_by: 2 }, listed, { jobs: run().jobs }]), wait: async () => {} });
  assert.deepEqual(dropped, { pass: true, run: 7, event: 'push', checks: ['verify', 'lean'] });
  assert.match(calls[4], /event=push&branch=main/);
  calls.length = 0;
  // A queue read that fails after its retries (the listing, the run's jobs, or the compare) leaves the verdict to the push run.
  for (const [failing, at] of [['listing', burst(7)], ['jobs', [{ workflow_runs: [queued({ jobs: undefined })] }, ...burst(7)]], ['compare', [{ workflow_runs: [queued({ jobs: undefined })] }, { jobs: run().jobs }, 404, 404, 404]]]) {
    const fallback = await readCiVerdict({ repository: 'o/r', sha, token: 't', fetchImpl: answers([rules(), ...at, listed, { jobs: run().jobs }]), wait: async () => {} });
    assert.deepEqual(fallback, { pass: true, run: 7, event: 'push', checks: ['verify', 'lean'] }, `the queue's ${failing} failed`);
    calls.length = 0;
  }
  // When the push run does not pass either, the refusal names the unread queue run and the push run.
  const both = await readCiVerdict({ repository: 'o/r', sha, token: 't', fetchImpl: answers([rules(), ...burst(7), listed, { jobs: [job('verify', 'failure'), job('lean')] }]), wait: async () => {} });
  assert.equal(both.pass, false);
  assert.match(both.reason, /^the merge-queue run of a{40} could not be read \(GitHub answered 502 for .*event=merge_group.*\); ci\.yml run 7: verify is failure$/);
  calls.length = 0;
  // A compare that could not be read does not say main lacks the commit: the refusal says only that it could not be read.
  const unread = await readCiVerdict({ repository: 'o/r', sha, token: 't', fetchImpl: answers([rules(), { workflow_runs: [queued({ jobs: undefined })] }, { jobs: run().jobs }, 404, 404, 404, listed, { jobs: [job('verify', 'failure'), job('lean')] }]), wait: async () => {} });
  assert.match(unread.reason, /^the merge-queue run of a{40} could not be read \(GitHub answered 404 for repos\/o\/r\/compare\/a{40}\.\.\.main\); ci\.yml run 7: verify is failure$/);
  calls.length = 0;
  // The filtered listings lag behind the runs (a cut refused on 2026-12-02): runs of the commit that only the newest unfiltered
  // runs hold are found there, newest first, and runs of other commits or other events there count for nothing.
  const other = 'd'.repeat(40);
  const recent = { workflow_runs: [run({ id: 12, head_sha: other }), run({ id: 11, event: 'pull_request', head_branch: 'fix' }), queued({ id: 10, jobs: undefined }), queued({ id: 6, jobs: undefined })] };
  const lagging = await readCiVerdict({ repository: 'o/r', sha, token: 't', fetchImpl: answers([rules(), none, recent, { jobs: run().jobs }, { status: 'identical' }]), wait: async () => {} });
  assert.deepEqual(lagging, { pass: true, run: 10, event: 'merge_group', checks: ['verify', 'lean'] });
  assert.match(calls[2], /ci\.yml\/runs\?per_page=100$/);
  assert.match(calls[3], /actions\/runs\/10\/jobs/);
  calls.length = 0;
  // A filtered listing holding only another commit's run has not found this one's.
  const strayed = await readCiVerdict({ repository: 'o/r', sha, token: 't', fetchImpl: answers([rules(), { workflow_runs: [queued({ id: 3, head_sha: other })] }, recent, { jobs: run().jobs }, { status: 'ahead' }]), wait: async () => {} });
  assert.deepEqual(strayed, { pass: true, run: 10, event: 'merge_group', checks: ['verify', 'lean'] });
  calls.length = 0;
  // The newest runs hold the commit's push run for the queue's fallback too; only the push listing's copy has its jobs read, and it
  // is the one the verdict reads (each answer is an object of its own, as each response is).
  const pushOnly = { workflow_runs: [run({ id: 13, head_sha: other }), run({ id: 9, jobs: undefined }), run({ id: 8, jobs: undefined })] };
  const lateQueue = await readCiVerdict({ repository: 'o/r', sha, token: 't', fetchImpl: answers([rules(), none, pushOnly, none, pushOnly, { jobs: run().jobs }]), wait: async () => {} });
  assert.deepEqual(lateQueue, { pass: true, run: 9, event: 'push', checks: ['verify', 'lean'] });
  assert.match(calls[5], /actions\/runs\/9\/jobs/);
  calls.length = 0;
  const elsewhere = { workflow_runs: [run({ id: 13, head_sha: other }), run({ id: 11, event: 'pull_request', head_branch: 'fix' }), queued({ id: 4, head_branch: 'gh-readonly-queue/release/x' })] };
  const absent = await readCiVerdict({ repository: 'o/r', sha, token: 't', fetchImpl: answers([rules(), none, elsewhere, none, elsewhere]), wait: async () => {} });
  assert.deepEqual(absent, { pass: false, reason: `ci.yml has no push run on main for ${sha}` });
  assert.equal(calls.length, 5);
  calls.length = 0;
  // An unfiltered listing that is not a list leaves the filtered one's answer; a filtered one that is not a list is unreadable.
  const noList = await readCiVerdict({ repository: 'o/r', sha, token: 't', fetchImpl: answers([rules(), none, { total_count: 3 }, none, { total_count: 3 }]), wait: async () => {} });
  assert.deepEqual(noList, { pass: false, reason: `ci.yml has no push run on main for ${sha}` });
  calls.length = 0;
  const unreadable = await readCiVerdict({ repository: 'o/r', sha, token: 't', fetchImpl: answers([rules(), { total_count: 1 }, { total_count: 1 }]), wait: async () => {} });
  assert.deepEqual(unreadable, { pass: false, reason: 'the CI runs could not be read' });
  assert.equal(calls.length, 3);
  calls.length = 0;
  // A filtered listing that holds the run is the answer: the unfiltered one is not read.
  await readCiVerdict({ repository: 'o/r', sha, token: 't', fetchImpl: answers([rules(), none, none, listed, { jobs: run().jobs }]), wait: async () => {} });
  assert.equal(calls.filter(url => /runs\?per_page=100$/.test(url)).length, 1);
  calls.length = 0;
  // Main's required checks are not the queue's: a failed read of them still stops the release.
  await assert.rejects(readCiVerdict({ repository: 'o/r', sha, token: 't', fetchImpl: answers(burst(7)), wait: async () => {} }), /GitHub answered 502/);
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
