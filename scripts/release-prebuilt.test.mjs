// Which merge queue archives a release takes (scripts/release-prebuilt.mjs): only those of a release-archives.yml merge_group run of
// exactly the tag's one parent, once its release-archives and release-smoke jobs passed, named for the tag's tree and kept by
// release-archives itself (by artifact id), with the smoke's receipts as it kept them, and each file signed by that job's
// attestation; anything else builds them in the verify job.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import * as prebuilt from './release-prebuilt.mjs';

const { adoptReceipts, artifactName, attestationArgs, CUTS, attestedBy, checkArchive, findPrebuilt, JOB, queueBundles, RECEIPT_FILES, receiptName, SIGN_JOB, SMOKE_JOB, SMOKE_MINUTES, signatureSummary, timedChecks, trustArchives, waitMinutes, WORKFLOW } = prebuilt;

const PARENT = 'a'.repeat(40);
const TREE = 'b'.repeat(40);
const QUEUE_BRANCH = `gh-readonly-queue/main/pr-1-${'c'.repeat(40)}`;
const queueRun = (id, extra = {}) => ({ id, head_sha: PARENT, event: 'merge_group', path: '.github/workflows/release-archives.yml', head_branch: QUEUE_BRANCH, created_at: `2026-12-02T07:0${id % 10}:00Z`, ...extra });

const ENDED = '2026-12-02T07:20:00Z';
const passed = { status: 'completed', conclusion: 'success', completed_at: ENDED };
const SMOKED = '2026-12-02T07:26:10Z';
const kept = { id: 11, name: artifactName(TREE), expired: false, created_at: '2026-12-02T07:19:30Z' };
const receipts = { id: 12, name: receiptName(TREE), expired: false, created_at: '2026-12-02T07:26:00Z' };
const FOUND = { found: true, run: 1, ref: `refs/heads/${QUEUE_BRANCH}`, artifact: { name: `release-archives-${TREE}`, id: 11 }, receipt: { name: `release-receipt-${TREE}`, id: 12 } };

/** The later cuts' pack jobs, passed with no archives of TREE: the run's other jobs by default. */
const LATER_CUTS = { 'release-archives-alone': [passed], 'release-archives-after': [passed] };

/** An API over fixed answers: `jobs`, `sign` and `smoke` are lists of release-archives', release-sign's and release-smoke's states
 *  read in turn (the last one repeats), null while the run lists no such job, and `more` such lists for other jobs by name; `status` the run's own status, read in turn the same
 *  way. `others` jobs of the run come first, listed `perPage` to a page. A receipt artifact is listed only from the `receiptFrom`th
 *  read of the jobs on. Records every path read. */
function fake({ runs = [queueRun(1)], jobs = [passed], sign = [passed], smoke = [{ ...passed, completed_at: SMOKED }], more = LATER_CUTS, status = ['completed'], artifacts = [kept, receipts], receiptFrom = 0, others = 1, perPage = 100 } = {}) {
  const read = [];
  let turn = 0;
  let statusTurn = 0;
  const api = async path => {
    read.push(path);
    if (path.startsWith('actions/workflows/release-archives.yml/runs?')) return { workflow_runs: runs };
    const run = path.match(/^actions\/runs\/(\d+)$/);
    if (run) return { id: Number(run[1]), status: status[Math.min(statusTurn++, status.length - 1)] };
    const paged = path.match(/^actions\/runs\/\d+\/jobs\?per_page=100&page=(\d+)$/);
    if (paged) {
      const page = Number(paged[1]);
      const at = states => states[Math.min(turn, states.length - 1)];
      const [job, signed, smoked] = [jobs, sign, smoke].map(at);
      const later = Object.entries(more).flatMap(([name, states]) => (at(states) ? [{ name, ...at(states) }] : []));
      if (page === 1) turn += 1;
      const all = [...Array.from({ length: others }, (_, at) => ({ name: `other ${at}`, status: 'completed', conclusion: 'success' })), ...(job ? [{ name: JOB, ...job }] : []), ...later, ...(signed ? [{ name: SIGN_JOB, ...signed }] : []), ...(smoked ? [{ name: SMOKE_JOB, ...smoked }] : [])];
      return { total_count: all.length, jobs: all.slice((page - 1) * perPage, page * perPage) };
    }
    if (/^actions\/runs\/\d+\/artifacts\?/.test(path)) return { artifacts: artifacts.filter(each => turn >= receiptFrom || !String(each?.name).startsWith('release-receipt-')) };
    throw new Error(`unexpected read ${path}`);
  };
  return { api, read };
}

const clock = (start = 0) => { let at = start; return { now: () => at, wait: async ms => { at += ms; } }; };

test('the queue run of the tag\'s parent that built and smoked this tree\'s archives is the one taken', async () => {
  const { api, read } = fake();
  assert.deepEqual(await findPrebuilt({ tree: TREE, parents: [PARENT], api, ...clock() }), FOUND, 'the artifacts by id, which the action downloads: a later upload of the same name is another artifact');
  assert.equal(WORKFLOW, '.github/workflows/release-archives.yml');
  assert.equal(read[0], `actions/workflows/release-archives.yml/runs?event=merge_group&head_sha=${PARENT}&per_page=20`);
  assert.deepEqual(read.slice(-2), [`actions/runs/1/artifacts?name=release-archives-${TREE}&per_page=10`, `actions/runs/1/artifacts?name=release-receipt-${TREE}&per_page=10`]);
});

test('a tag that is not one commit on a main commit reads nothing and builds its own', async () => {
  for (const parents of [[], [PARENT, 'd'.repeat(40)]]) {
    const { api, read } = fake();
    const said = await findPrebuilt({ tree: TREE, parents, api, ...clock() });
    assert.equal(said.found, false);
    assert.match(said.reason, new RegExp(`the tag has ${parents.length} parents`));
    assert.deepEqual(read, []);
  }
});

test('only a release-archives.yml merge_group run on main\'s queue of exactly the parent counts, the newest of them', async () => {
  const others = [
    queueRun(2, { event: 'pull_request' }),
    queueRun(3, { path: '.github/workflows/ci.yml' }),
    queueRun(4, { head_sha: 'e'.repeat(40) }),
    queueRun(5, { head_branch: 'gh-readonly-queue/other/pr-1' }),
    queueRun(6, { head_branch: null }),
  ];
  assert.deepEqual(await findPrebuilt({ tree: TREE, parents: [PARENT], api: fake({ runs: others }).api, ...clock() }), { found: false, reason: `no merge queue run of ${PARENT}` });
  const { api, read } = fake({ runs: [...others, queueRun(7), queueRun(8, { created_at: '2026-12-02T07:30:00Z' })] });
  assert.equal((await findPrebuilt({ tree: TREE, parents: [PARENT], api, ...clock() })).run, 8);
  assert.ok(read.includes('actions/runs/8/jobs?per_page=100&page=1'));
});

test('release-archives and release-smoke still running are waited for, and the archives taken once both passed', async () => {
  const { api, read } = fake({ jobs: [{ status: 'queued' }, { status: 'in_progress' }, passed], smoke: [{ status: 'waiting' }, { status: 'waiting' }, { status: 'in_progress' }, { ...passed, completed_at: SMOKED }] });
  const time = clock();
  const said = await findPrebuilt({ tree: TREE, parents: [PARENT], api, ...time, deadline: 12 * 60_000, every: 15_000 });
  assert.equal(said.found, true);
  assert.equal(time.now(), 45_000, 'three waits of 15 s: the smoke ends last');
  assert.equal(read.filter(path => path.includes('/jobs?')).length, 4);
});

test('the run\'s jobs are read page by page until every one is listed', async () => {
  const { api, read } = fake({ others: 1, perPage: 2 });
  assert.deepEqual(await findPrebuilt({ tree: TREE, parents: [PARENT], api, ...clock() }), FOUND, 'release-sign and release-smoke are on the third page');
  assert.deepEqual(read.filter(path => path.includes('/jobs?')), [1, 2, 3].map(page => `actions/runs/1/jobs?per_page=100&page=${page}`));
});

test('a job still running at the deadline, one that did not pass, or none at all leaves the verify job to build', async () => {
  assert.equal(SIGN_JOB, 'release-sign');
  for (const [states, name] of [[{ jobs: [{ status: 'in_progress' }] }, JOB], [{ sign: [{ status: 'in_progress' }] }, SIGN_JOB], [{ smoke: [{ status: 'in_progress' }] }, SMOKE_JOB]]) {
    const time = clock();
    const late = await findPrebuilt({ tree: TREE, parents: [PARENT], api: fake(states).api, ...time, deadline: 60_000, every: 15_000 });
    assert.deepEqual(late, { found: false, reason: `${name} in the merge queue run 1 of ${PARENT} was still in_progress at the deadline` });
    assert.ok(time.now() <= 60_000, 'it does not wait past the deadline');
  }
  for (const conclusion of ['failure', 'cancelled', 'skipped']) {
    for (const [states, name] of [[{ jobs: [{ status: 'completed', conclusion }] }, JOB], [{ sign: [{ status: 'completed', conclusion }] }, SIGN_JOB], [{ smoke: [{ status: 'completed', conclusion }] }, SMOKE_JOB]]) {
      const { api, read } = fake(states);
      assert.deepEqual(await findPrebuilt({ tree: TREE, parents: [PARENT], api, ...clock() }), { found: false, reason: `${name} in the merge queue run 1 of ${PARENT} concluded ${conclusion}` });
      const looked = read.filter(path => path.includes('/artifacts?'));
      assert.ok(!looked.some(path => path.includes(`name=${receiptName(TREE)}&`)), 'no receipt once a job of the cut did not pass');
      if (name === JOB) assert.ok(!looked.some(path => path.includes(`name=${artifactName(TREE)}&`)), 'nor the archives of a pack job that did not pass');
    }
  }
  for (const [states, name] of [[{ jobs: [null] }, JOB], [{ sign: [null] }, SIGN_JOB], [{ smoke: [null] }, SMOKE_JOB]]) {
    const { api, read } = fake(states);
    assert.deepEqual(await findPrebuilt({ tree: TREE, parents: [PARENT], api, ...clock() }), { found: false, reason: `the merge queue run 1 of ${PARENT} has no ${name} job` }, 'the run ended without it');
    assert.ok(read.includes('actions/runs/1'), 'the run\'s own status is read before a missing job is taken as none');
  }
});

// beta.227: the verify job looked while release-archives was still packing, and the run listed neither release-sign nor
// release-smoke (GitHub lists a job that needs another only once that one ends): that was taken as no job, and it built. Its tree
// was the first cut's, whose receipts the smoke kept 3 minutes later, before it went on to smoke the run's two other cuts.
const SMOKING = { status: 'in_progress', started_at: '2026-12-02T07:21:00Z' };
test('release-sign and release-smoke not listed yet are waited for, and this tree\'s receipts taken once the running smoke kept them', async () => {
  const { api, read } = fake({
    jobs: [{ status: 'in_progress' }, passed],
    sign: [null, { status: 'in_progress' }, passed],
    smoke: [null, SMOKING],
    status: ['in_progress'],
    artifacts: [kept, { ...receipts, created_at: '2026-12-02T07:23:20Z' }, { ...receipts, id: 15, name: receiptName('f'.repeat(40)), created_at: '2026-12-02T07:25:40Z' }],
    receiptFrom: 4,
  });
  const time = clock();
  const said = await findPrebuilt({ tree: TREE, parents: [PARENT], api, ...time, deadline: 6 * 60_000, every: 15_000 });
  assert.deepEqual(said, FOUND, 'while the smoke goes on to the other cuts');
  assert.equal(time.now(), 45_000, 'three waits of 15 s: the receipts are kept on the fourth read');
  assert.equal(read.filter(path => path === 'actions/runs/1').length, 0, 'the run is read only while a job it needs is not listed: the pack jobs are, from its start, and the cut\'s sign and smoke jobs were by the time it was found');
  assert.deepEqual(read.filter(path => path.includes('/artifacts?')), [
    `actions/runs/1/artifacts?name=release-archives-alone-${TREE}&per_page=10`,
    `actions/runs/1/artifacts?name=release-archives-after-${TREE}&per_page=10`,
    `actions/runs/1/artifacts?name=release-archives-${TREE}&per_page=10`,
    `actions/runs/1/artifacts?name=release-receipt-${TREE}&per_page=10`, `actions/runs/1/artifacts?name=release-receipt-${TREE}&per_page=10`,
  ], 'each cut\'s archives once its pack job passed, read once; no receipt is looked for until release-sign passed too');
});

const SMOKE_START = Date.parse(SMOKING.started_at);
test('while the smoke runs, a receipt made before it started, or two of one name, is refused; none by the deadline builds', async () => {
  const early = artifacts => findPrebuilt({ tree: TREE, parents: [PARENT], api: fake({ smoke: [SMOKING], artifacts }).api, ...clock(SMOKE_START + 9 * 60_000), deadline: SMOKE_START + 10 * 60_000, every: 15_000 });
  assert.deepEqual(await early([kept, { ...receipts, created_at: '2026-12-02T07:20:59Z' }]), { found: false, reason: `release-receipt-${TREE} in the merge queue run 1 of ${PARENT} was made at 2026-12-02T07:20:59Z, not by ${SMOKE_JOB} (it started at ${SMOKING.started_at})` });
  assert.deepEqual(await early([kept, receipts, { ...receipts, id: 14 }]), { found: false, reason: `the merge queue run 1 of ${PARENT} kept 2 artifacts named release-receipt-${TREE}` });
  assert.deepEqual(await early([kept, { ...receipts, name: receiptName('f'.repeat(40)) }]), { found: false, reason: `${SMOKE_JOB} in the merge queue run 1 of ${PARENT} had kept no release-receipt-${TREE} yet at the deadline` }, 'another cut\'s receipts are not this tree\'s');
  const unstarted = await findPrebuilt({ tree: TREE, parents: [PARENT], api: fake({ smoke: [{ status: 'in_progress' }] }).api, ...clock(), deadline: 60_000, every: 15_000 });
  assert.equal(unstarted.reason, `${SMOKE_JOB} in the merge queue run 1 of ${PARENT} was still in_progress at the deadline`, 'a smoke with no start is waited for to its end');
});

test('a job still not listed at the deadline while the run goes on leaves the verify job to build, saying so', async () => {
  for (const [states, name] of [[{ sign: [null] }, SIGN_JOB], [{ smoke: [null] }, SMOKE_JOB], [{ jobs: [null], sign: [null], smoke: [null] }, JOB]]) {
    const time = clock();
    const late = await findPrebuilt({ tree: TREE, parents: [PARENT], api: fake({ ...states, status: ['in_progress'] }).api, ...time, deadline: 60_000, every: 15_000 });
    assert.deepEqual(late, { found: false, reason: `${name} in the merge queue run 1 of ${PARENT} was not listed yet at the deadline (the run was in_progress)` });
    assert.ok(time.now() <= 60_000, 'it does not wait past the deadline');
  }
  // A job that is still running names itself first: the one it is waiting on.
  const late = await findPrebuilt({ tree: TREE, parents: [PARENT], api: fake({ jobs: [{ status: 'in_progress' }], sign: [null], smoke: [null], status: ['in_progress'] }).api, ...clock(), deadline: 60_000, every: 15_000 });
  assert.equal(late.reason, `${JOB} in the merge queue run 1 of ${PARENT} was still in_progress at the deadline`);
});

// beta.230: the queue's three cuts were all of other trees (a release was tagged after it cut), which the archives it kept said once
// release-archives ended; the verify job still waited out its 6 minutes for the smoke of those other trees before it built.
test('once release-archives passed, a run that kept no archives of this tree is not waited on: the verify job builds at once', async () => {
  const { api, read } = fake({ sign: [{ status: 'in_progress' }], smoke: [null], status: ['in_progress'], artifacts: [{ ...kept, name: artifactName('f'.repeat(40)) }] });
  const time = clock();
  assert.deepEqual(await findPrebuilt({ tree: TREE, parents: [PARENT], api, ...time, deadline: 6 * 60_000, every: 15_000 }), { found: false, reason: `the merge queue run 1 of ${PARENT} kept no release-archives-${TREE}: its cuts were other trees` });
  assert.equal(time.now(), 0, 'no wait');
  assert.equal(read.filter(path => path.includes('/artifacts?')).length, 3, 'each cut\'s own name, once');
  // While release-archives still packs, nothing it keeps is read: what it has kept so far is not all it keeps.
  const packing = fake({ jobs: [{ status: 'in_progress' }], sign: [null], smoke: [null], status: ['in_progress'], artifacts: [] });
  assert.match((await findPrebuilt({ tree: TREE, parents: [PARENT], api: packing.api, ...clock(), deadline: 60_000, every: 15_000 })).reason, /release-archives in the merge queue run 1 of .* was still in_progress at the deadline/);
  assert.ok(!packing.read.some(path => path.includes(`name=${artifactName(TREE)}&`)), 'nothing of its own name, while the cuts that ended are read');
});

// beta.233: this tree was the run's third cut. Its archives were packed and signed, and the smoke kept its receipts at 6 min 21 s,
// 33 s after the verify job's 6 minutes ended; the verify job then built them in 6 min 48 s.
test('a smoke running on this tree\'s packed and signed archives is waited for past the deadline, up to SMOKE_MINUTES from its start', async () => {
  assert.equal(SMOKE_MINUTES, 9);
  const start = SMOKE_START + 68_000;
  const { api } = fake({ smoke: [SMOKING], status: ['in_progress'], artifacts: [kept, { ...receipts, created_at: '2026-12-02T07:28:29Z' }], receiptFrom: 27 });
  const time = clock(start);
  assert.deepEqual(await findPrebuilt({ tree: TREE, parents: [PARENT], api, ...time, deadline: start + 6 * 60_000, every: 15_000 }), FOUND);
  assert.equal(time.now() - start, 390_000, 'the receipts on the 27th read, 30 s past the deadline');
  // No receipts by then: it stops at the smoke's bound, not at the smoke's end.
  const bound = clock(start);
  const none = await findPrebuilt({ tree: TREE, parents: [PARENT], api: fake({ smoke: [SMOKING], status: ['in_progress'], artifacts: [kept] }).api, ...bound, deadline: start + 6 * 60_000, every: 15_000 });
  assert.equal(none.reason, `${SMOKE_JOB} in the merge queue run 1 of ${PARENT} had kept no release-receipt-${TREE} yet at the deadline`);
  assert.ok(bound.now() <= SMOKE_START + SMOKE_MINUTES * 60_000 && bound.now() > SMOKE_START + SMOKE_MINUTES * 60_000 - 15_000, 'it stops within one read of the bound');
  // A smoke that fails meanwhile builds at once.
  const failing = clock(start);
  const failed = await findPrebuilt({ tree: TREE, parents: [PARENT], api: fake({ smoke: [...Array(26).fill(SMOKING), { status: 'completed', conclusion: 'failure' }], status: ['in_progress'], artifacts: [kept] }).api, ...failing, deadline: start + 6 * 60_000, every: 15_000 });
  assert.equal(failed.reason, `${SMOKE_JOB} in the merge queue run 1 of ${PARENT} concluded failure`);
  assert.equal(failing.now() - start, 390_000, 'the 27th read, past the deadline');
});

test('the deadline is not moved for a smoke that has not started, before release-sign passed, or to before itself', async () => {
  const start = SMOKE_START + 68_000;
  // release-smoke needs only release-archives: it can start before release-sign ends (beta.233's started 47 s before).
  for (const states of [{ smoke: [{ status: 'in_progress' }] }, { smoke: [{ status: 'queued', started_at: SMOKING.started_at }] }, { sign: [{ status: 'in_progress' }], smoke: [null] }, { sign: [{ status: 'in_progress' }], smoke: [SMOKING] }]) {
    const time = clock(start);
    const late = await findPrebuilt({ tree: TREE, parents: [PARENT], api: fake({ ...states, status: ['in_progress'], artifacts: [kept] }).api, ...time, deadline: start + 6 * 60_000, every: 15_000 });
    assert.equal(late.found, false);
    assert.ok(time.now() <= start + 6 * 60_000, `${JSON.stringify(states)} waits only to the deadline`);
  }
  // A smoke whose bound passed before the deadline is still waited for to the deadline.
  const time = clock(SMOKE_START + 9 * 60_000);
  await findPrebuilt({ tree: TREE, parents: [PARENT], api: fake({ smoke: [SMOKING], status: ['in_progress'], artifacts: [kept] }).api, ...time, deadline: SMOKE_START + 10 * 60_000, every: 15_000 });
  assert.ok(time.now() > SMOKE_START + 10 * 60_000 - 15_000, 'to within one read of the deadline');
});

test('the archives are taken only as release-archives kept them: an artifact of that name made after it ended is refused', async () => {
  const at = created_at => findPrebuilt({ tree: TREE, parents: [PARENT], api: fake({ artifacts: [{ ...kept, created_at }, receipts] }).api, ...clock() });
  assert.equal((await at(ENDED)).found, true, 'made as it ended');
  // release-smoke, or any later job of the run, uploading over it with overwrite.
  for (const created_at of ['2026-12-02T07:20:01Z', undefined, 'soon']) {
    assert.deepEqual(await at(created_at), { found: false, reason: `release-archives-${TREE} in the merge queue run 1 of ${PARENT} was made at ${created_at}, not by ${JOB} (it ended at ${ENDED})` });
  }
});

test('the receipts are taken only as release-smoke kept them: a receipt artifact made after it ended is refused', async () => {
  const at = created_at => findPrebuilt({ tree: TREE, parents: [PARENT], api: fake({ artifacts: [kept, { ...receipts, created_at }] }).api, ...clock() });
  assert.deepEqual(await at(SMOKED), FOUND, 'made as it ended');
  for (const created_at of ['2026-12-02T07:26:11Z', undefined]) {
    assert.deepEqual(await at(created_at), { found: false, reason: `release-receipt-${TREE} in the merge queue run 1 of ${PARENT} was made at ${created_at}, not by ${SMOKE_JOB} (it ended at ${SMOKED})` });
  }
});

test('two artifacts of one name are neither taken: which one a download by name gets is not the one checked', async () => {
  for (const artifacts of [[kept, { ...kept, id: 13 }, receipts], [kept, receipts, { ...receipts, id: 14 }]]) {
    const name = artifacts[1].id === 13 ? artifactName(TREE) : receiptName(TREE);
    assert.deepEqual(await findPrebuilt({ tree: TREE, parents: [PARENT], api: fake({ artifacts }).api, ...clock() }), { found: false, reason: `the merge queue run 1 of ${PARENT} kept 2 artifacts named ${name}` });
  }
  assert.deepEqual(await findPrebuilt({ tree: TREE, parents: [PARENT], api: fake({ artifacts: [{ ...kept, id: 9, expired: true }, kept, receipts] }).api, ...clock() }), FOUND, 'an expired one is gone');
});

test('archives with no receipt of their smoke are not taken', async () => {
  for (const artifacts of [[kept], [kept, { ...receipts, expired: true }], [kept, { ...receipts, name: receiptName('f'.repeat(40)) }]]) {
    assert.deepEqual(await findPrebuilt({ tree: TREE, parents: [PARENT], api: fake({ artifacts }).api, ...clock() }), { found: false, reason: `the merge queue run 1 of ${PARENT} kept no release-receipt-${TREE}` });
  }
});

test('the wait is 12 minutes unless --wait-minutes names one from 0 to 60', () => {
  assert.equal(waitMinutes(['node', 'release-prebuilt.mjs']), 12);
  assert.equal(waitMinutes(['node', 'release-prebuilt.mjs', '--wait-minutes', '3']), 3);
  assert.equal(waitMinutes(['node', 'release-prebuilt.mjs', '--wait-minutes', '0']), 0);
  assert.equal(waitMinutes(['node', 'release-prebuilt.mjs', '--wait-minutes', '60']), 60);
  assert.equal(waitMinutes(['node', 'release-prebuilt.mjs', '--wait-minutes', '1.5']), 1.5);
  for (const bad of [[], [''], ['-1'], ['61'], ['soon'], ['Infinity']]) {
    assert.throws(() => waitMinutes(['node', 'release-prebuilt.mjs', '--wait-minutes', ...bad]), /--wait-minutes takes a number of minutes from 0 to 60/);
  }
});

// The run's cuts are packed, signed and smoked by jobs of their own, side by side (CUTS). beta.552's tree was the first of three
// cuts: packed 4 minutes into the run, it was smoked only once the third cut was packed, and its receipts came at 13.6 minutes.
const [, ALONE, AFTER] = CUTS;
const SMOKED_ALONE = { ...passed, completed_at: SMOKED };
const keptAlone = { id: 21, name: artifactName(TREE, ALONE), expired: false, created_at: '2026-12-02T07:19:40Z' };
const receiptsAlone = { id: 22, name: receiptName(TREE, ALONE), expired: false, created_at: '2026-12-02T07:26:05Z' };
const FOUND_ALONE = { ...FOUND, artifact: { name: `release-archives-alone-${TREE}`, id: 21 }, receipt: { name: `release-receipt-alone-${TREE}`, id: 22 } };

test('the first cut\'s archives are taken as soon as its own jobs passed, while the other cuts are still packed', async () => {
  const { api, read } = fake({ more: { [ALONE.pack]: [{ status: 'in_progress' }], [AFTER.pack]: [{ status: 'queued' }] }, status: ['in_progress'] });
  const time = clock();
  assert.deepEqual(await findPrebuilt({ tree: TREE, parents: [PARENT], api, ...time, deadline: 6 * 60_000, every: 15_000 }), FOUND);
  assert.equal(time.now(), 0, 'no wait for the other cuts');
  assert.ok(!read.some(path => /name=release-archives-(alone|after)-/.test(path)), 'nor a read of what they keep');
});

test('a later cut\'s archives are taken from that cut\'s own jobs, under its own names', async () => {
  const more = { [ALONE.pack]: [passed], [AFTER.pack]: [passed], [ALONE.sign]: [passed], [ALONE.smoke]: [SMOKED_ALONE] };
  // The first cut's sign and smoke jobs are still running: they are not this tree's.
  const { api } = fake({ more, sign: [{ status: 'in_progress' }], smoke: [null], status: ['in_progress'], artifacts: [keptAlone, receiptsAlone] });
  const time = clock();
  assert.deepEqual(await findPrebuilt({ tree: TREE, parents: [PARENT], api, ...time, deadline: 6 * 60_000, every: 15_000 }), FOUND_ALONE);
  assert.equal(time.now(), 0);
  // The first cut still packing is not waited for once the alone cut's jobs passed, even with no poll left before the deadline.
  const packing = fake({ jobs: [{ status: 'in_progress' }], more, sign: [null], smoke: [null], status: ['in_progress'], artifacts: [keptAlone, receiptsAlone] });
  const unwaited = clock();
  assert.deepEqual(await findPrebuilt({ tree: TREE, parents: [PARENT], api: packing.api, ...unwaited, deadline: 10_000, every: 15_000 }), FOUND_ALONE);
  assert.equal(unwaited.now(), 0, 'taken on the first read');
  // Its smoke still running is waited for, and its receipts taken once it kept them; the first cut's receipts of the tree are not its.
  const smoking = { ...more, [ALONE.smoke]: [SMOKING, SMOKING, SMOKED_ALONE] };
  const late = fake({ more: smoking, status: ['in_progress'], artifacts: [keptAlone, receiptsAlone], receiptFrom: 2 });
  const waited = clock();
  assert.deepEqual(await findPrebuilt({ tree: TREE, parents: [PARENT], api: late.api, ...waited, deadline: 6 * 60_000, every: 15_000 }), FOUND_ALONE);
  assert.equal(waited.now(), 15_000, 'the receipts on the second read, while the smoke goes on');
  const foreign = fake({ more, artifacts: [keptAlone, receipts] });
  assert.deepEqual(await findPrebuilt({ tree: TREE, parents: [PARENT], api: foreign.api, ...clock() }), { found: false, reason: `the merge queue run 1 of ${PARENT} kept no release-receipt-alone-${TREE}` });
  // That cut's sign or smoke job failing is that cut's end: the release builds.
  for (const [name, states] of [[ALONE.sign, { [ALONE.sign]: [{ status: 'completed', conclusion: 'failure' }] }], [ALONE.smoke, { [ALONE.smoke]: [{ status: 'completed', conclusion: 'failure' }] }]]) {
    const said = await findPrebuilt({ tree: TREE, parents: [PARENT], api: fake({ more: { ...more, ...states }, artifacts: [keptAlone, receiptsAlone] }).api, ...clock() });
    assert.deepEqual(said, { found: false, reason: `${name} in the merge queue run 1 of ${PARENT} concluded failure` });
  }
  // A run that ended without that cut's sign job has none.
  const unsigned = { ...more };
  delete unsigned[ALONE.sign];
  assert.deepEqual(await findPrebuilt({ tree: TREE, parents: [PARENT], api: fake({ more: unsigned, artifacts: [keptAlone, receiptsAlone] }).api, ...clock() }), { found: false, reason: `the merge queue run 1 of ${PARENT} has no ${ALONE.sign} job` });
});

test('until a cut kept this tree\'s archives, every pack job still running is waited for; once all ended without them, the release builds', async () => {
  const more = { [ALONE.pack]: [{ status: 'in_progress' }, { status: 'in_progress' }, passed], [AFTER.pack]: [passed], [ALONE.sign]: [passed], [ALONE.smoke]: [SMOKED_ALONE] };
  const { api, read } = fake({ more, artifacts: [{ ...kept, name: artifactName('f'.repeat(40)) }, keptAlone, receiptsAlone] });
  const time = clock();
  assert.deepEqual(await findPrebuilt({ tree: TREE, parents: [PARENT], api, ...time, deadline: 6 * 60_000, every: 15_000 }), FOUND_ALONE);
  assert.equal(time.now(), 30_000, 'the alone cut passed on the third read');
  for (const name of [artifactName(TREE), artifactName(TREE, AFTER)]) assert.equal(read.filter(path => path.includes(`name=${name}&`)).length, 1, `${name}: what a pack job that ended kept is read once`);
  // Still running at the deadline: that job is the reason.
  const late = await findPrebuilt({ tree: TREE, parents: [PARENT], api: fake({ more: { ...more, [ALONE.pack]: [{ status: 'in_progress' }] }, artifacts: [] }).api, ...clock(), deadline: 60_000, every: 15_000 });
  assert.equal(late.reason, `${ALONE.pack} in the merge queue run 1 of ${PARENT} was still in_progress at the deadline`);
  // A cut that failed stops nothing another cut kept; when none kept this tree's, it is the reason.
  const failing = { [ALONE.pack]: [{ status: 'completed', conclusion: 'failure' }], [AFTER.pack]: [passed] };
  assert.deepEqual(await findPrebuilt({ tree: TREE, parents: [PARENT], api: fake({ more: failing }).api, ...clock() }), FOUND);
  const firstFailed = fake({ jobs: [{ status: 'completed', conclusion: 'failure', completed_at: ENDED }], more: { [ALONE.pack]: [passed], [AFTER.pack]: [passed], [ALONE.sign]: [passed], [ALONE.smoke]: [SMOKED_ALONE] }, artifacts: [keptAlone, receiptsAlone] });
  assert.deepEqual(await findPrebuilt({ tree: TREE, parents: [PARENT], api: firstFailed.api, ...clock() }), FOUND_ALONE, 'the first cut failing stops nothing the alone cut kept');
  assert.deepEqual(await findPrebuilt({ tree: TREE, parents: [PARENT], api: fake({ more: failing, artifacts: [receipts] }).api, ...clock() }), { found: false, reason: `${ALONE.pack} in the merge queue run 1 of ${PARENT} concluded failure` });
  // A run that ended without a cut's pack job, and none of the others kept this tree's: it has none.
  assert.deepEqual(await findPrebuilt({ tree: TREE, parents: [PARENT], api: fake({ more: { [ALONE.pack]: [passed] }, artifacts: [receipts] }).api, ...clock() }), { found: false, reason: `the merge queue run 1 of ${PARENT} has no ${AFTER.pack} job` });
});

test('each cut\'s artifacts are named for its jobs: the first cut\'s as they were, the later cuts\' under their prefix', () => {
  assert.deepEqual(CUTS.map(cut => [artifactName(TREE, cut), receiptName(TREE, cut)]), [
    [`release-archives-${TREE}`, `release-receipt-${TREE}`],
    [`release-archives-alone-${TREE}`, `release-receipt-alone-${TREE}`],
    [`release-archives-after-${TREE}`, `release-receipt-after-${TREE}`],
  ]);
  assert.equal(artifactName(TREE), artifactName(TREE, CUTS[0]));
});

test('archives of another tree, or expired ones, are not this tag\'s', async () => {
  for (const artifacts of [[receipts], [{ ...kept, name: artifactName('f'.repeat(40)) }, receipts], [{ ...kept, expired: true }, receipts], [{ name: artifactName(TREE) }, receipts]]) {
    const said = await findPrebuilt({ tree: TREE, parents: [PARENT], api: fake({ artifacts }).api, ...clock() });
    assert.deepEqual(said, { found: false, reason: `the merge queue run 1 of ${PARENT} kept no release-archives-${TREE}: its cuts were other trees` });
  }
});

// A checkout of packages a and b, folded (a's changelog), with the queue's .release/ in it (its archives as real .tgz files, a's with
// that changelog, packed.json and the tree) and the smoke's receipts in a directory beside it.
const sha = data => createHash('sha256').update(data).digest('hex');
const CHANGELOG = '# @x/a\n\n## 1.0.0\n\n- What a release says.\n';

function tgz(t, files) {
  const staging = mkdtempSync(join(tmpdir(), 'release-prebuilt-pack-'));
  t.after(() => rmSync(staging, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) { mkdirSync(join(staging, 'package'), { recursive: true }); writeFileSync(join(staging, 'package', name), text); }
  // A fixed mtime: tar records each file's, so the same files packed a second apart would be other bytes, and a test that packs twice
  // would see two different archives.
  for (const name of Object.keys(files)) utimesSync(join(staging, 'package', name), 0, 0);
  utimesSync(join(staging, 'package'), 0, 0);
  execFileSync('tar', ['-czf', join(staging, 'out.tgz'), '-C', staging, 'package']);
  return readFileSync(join(staging, 'out.tgz'));
}

const AUDIT = { info: 0, low: 1, moderate: 0, high: 0, critical: 0, total: 1 };
const SMOKE_FILES = { 'npm-audit.json': `${JSON.stringify({ metadata: { vulnerabilities: AUDIT } })}\n`, 'audit-advisories.md': 'No advisories.\n', 'source-consumer.json': '{"status":"passed"}\n' };

function checkout(t, { tree = TREE, packed, receipt, archives, folded = CHANGELOG, missing = [], smoke = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'release-prebuilt-'));
  const smoked = mkdtempSync(join(tmpdir(), 'release-prebuilt-receipts-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(smoked, { recursive: true, force: true }); });
  const bytes = { a: tgz(t, { 'package.json': '{"name":"@x/a"}', 'CHANGELOG.md': CHANGELOG }), b: tgz(t, { 'package.json': '{"name":"@x/b"}' }) };
  for (const name of ['a', 'b']) {
    mkdirSync(join(root, 'packages', name), { recursive: true });
    writeFileSync(join(root, 'packages', name, 'package.json'), JSON.stringify({ name: `@x/${name}`, version: '1.0.0' }));
  }
  if (folded !== null) writeFileSync(join(root, 'packages', 'a', 'CHANGELOG.md'), folded);
  mkdirSync(join(root, '.release', 'packages'), { recursive: true });
  const files = archives ?? { 'x-a-1.0.0.tgz': bytes.a, 'x-b-1.0.0.tgz': bytes.b };
  for (const [file, data] of Object.entries(files)) writeFileSync(join(root, '.release', 'packages', file), data);
  const entries = [{ name: '@x/a', version: '1.0.0', filename: 'x-a-1.0.0.tgz', sha256: sha(bytes.a) }, { name: '@x/b', version: '1.0.0', filename: 'x-b-1.0.0.tgz', sha256: sha(bytes.b) }];
  const write = (file, value) => { if (value !== null) writeFileSync(file, JSON.stringify(value)); };
  write(join(root, '.release', 'packed.json'), packed !== undefined ? packed : { status: 'packed', packages: entries });
  write(join(smoked, 'verification.json'), receipt !== undefined ? receipt && { audit: { vulnerabilities: AUDIT }, ...receipt } : { status: 'passed', packages: entries, audit: { vulnerabilities: AUDIT } });
  for (const [file, text] of Object.entries({ ...SMOKE_FILES, ...smoke })) if (!missing.includes(file)) writeFileSync(join(smoked, file), text);
  for (const file of missing) rmSync(join(smoked, file), { force: true });
  if (tree !== null) writeFileSync(join(root, '.release', 'tree'), `${tree}\n`);
  return { root, receipts: smoked, bytes, entries };
}

const packages = [{ name: '@x/a', directory: 'a', version: '1.0.0' }, { name: '@x/b', directory: 'b', version: '1.0.0' }];
const SIGNED = ['.release/packed.json', '.release/tree', '.release/packages/x-a-1.0.0.tgz', '.release/packages/x-b-1.0.0.tgz'];
/** An attestation check that signs every file but `unsigned` (paths from the checkout), and records what it was asked. */
const signer = (root, unsigned = []) => {
  const asked = [];
  const attested = async file => { const at = file.slice(root.length + 1); asked.push(at); return !unsigned.includes(at); };
  return { attested, asked };
};

// Before any build (trustArchives): the queue's archives are taken without one only when its smoke passed on the very archives it
// packed, every package the release publishes among them at this tag's version, each archive is the one listed, signed by the
// queue's sign job, and packs this checkout's folded changelog, and the tree it cut is this tag's. Anything else builds, as before.
test('the queue\'s archives are taken before any build when its smoke passed on the archives it packed, each the one listed and signed by its sign job, with this checkout\'s changelog, of the tag\'s tree', async t => {
  const { root, receipts } = checkout(t);
  const { attested, asked } = signer(root);
  assert.deepEqual(await trustArchives({ root, tree: TREE, packages, receipts, attested }), { trusted: true });
  assert.deepEqual(asked.sort(), [...SIGNED].sort(), 'packed.json, the tree and every archive it lists');
});

// One gh at a time: with sixteen at once, a different file failed in each of three releases (one of them the tree, with a single
// attestation), while packed.json, checked alone first, never did. Against the bundle on disk each check is seconds.
test('the signatures are checked one at a time, in order: never two gh at once', async t => {
  const { root, receipts } = checkout(t);
  let running = 0;
  const seen = [];
  const order = [];
  const attested = async file => { running += 1; seen.push(running); order.push(file.slice(root.length + 1)); await new Promise(resolve => setTimeout(resolve, 5)); running -= 1; return true; };
  assert.deepEqual(await trustArchives({ root, tree: TREE, packages, receipts, attested }), { trusted: true });
  assert.deepEqual(seen, [1, 1, 1, 1], 'one at a time');
  assert.deepEqual(order, SIGNED, 'packed.json, the tree, then each archive as packed.json lists it');
  // The first refusal ends it: nothing after it is asked.
  const asked = [];
  const refuses = async file => { asked.push(file.slice(root.length + 1)); return !file.endsWith('tree'); };
  assert.deepEqual(await trustArchives({ root, tree: TREE, packages, receipts, attested: refuses }), { trusted: false, reason: 'the queue\'s sign job signed no .release/tree' });
  assert.deepEqual(asked, SIGNED.slice(0, 2));
});

// The job summary says how long the signature checks took, all of them, so a release's record can set it against a build.
test('the job summary gives the signature checks\' count and total time, and how they ended', async t => {
  const { root, receipts } = checkout(t);
  let at = 1_000;
  const { attested, stats } = timedChecks(async () => { at += 750; return true; }, () => at);
  assert.deepEqual(await trustArchives({ root, tree: TREE, packages, receipts, attested }), { trusted: true });
  assert.deepEqual(stats, { checked: 4, ms: 3_000 });
  assert.equal(signatureSummary(stats, { trusted: true }), 'Queue signature checks: 4 files, one at a time, in 3.0 s; the release takes the queue\'s archives.\n');
  assert.equal(signatureSummary({ checked: 2, ms: 1_234 }, { trusted: false, reason: 'the queue\'s sign job signed no .release/tree (gh: Error: x)' }), 'Queue signature checks: 2 files, one at a time, in 1.2 s; the queue\'s sign job signed no .release/tree (gh: Error: x): this job builds the tag.\n');
  assert.equal(signatureSummary({ checked: 0, ms: 0 }, { trusted: false, reason: 'the queue\'s smoke kept no npm-audit.json' }), 'Queue signature checks: none ran; the queue\'s smoke kept no npm-audit.json: this job builds the tag.\n');
  let then = 0;
  const { attested: failing, stats: counted } = timedChecks(async () => { then += 500; throw new Error('gh: not found'); }, () => then);
  await assert.rejects(failing('x'));
  assert.deepEqual(counted, { checked: 1, ms: 500 }, 'a check that throws still counts, and its time');
});

// The merge queue run's other jobs hold the run's artifact token: one of them (release-smoke runs code from the registry) could upload
// other bytes, a packed.json listing them and a tree. Only release-sign signs (it alone holds id-token: write, and runs no code of the
// repository's or the registry's), what release-archives kept, by artifact id: anything else is refused.
test('an archive, packed.json or tree the queue\'s sign job did not sign is not taken: the job builds', async t => {
  for (const unsigned of SIGNED) {
    const { root, receipts } = checkout(t);
    assert.deepEqual(await trustArchives({ root, tree: TREE, packages, receipts, attested: signer(root, [unsigned]).attested }), { trusted: false, reason: `the queue's sign job signed no ${unsigned}` }, unsigned);
  }
  {
    const { root, receipts } = checkout(t);
    const said = async file => file.endsWith('x-b-1.0.0.tgz') ? 'gh: Error: no matching attestation' : true;
    assert.deepEqual(await trustArchives({ root, tree: TREE, packages, receipts, attested: said }), { trusted: false, reason: 'the queue\'s sign job signed no .release/packages/x-b-1.0.0.tgz (gh: Error: no matching attestation)' }, 'why, when gh said');
  }
  const { root, receipts } = checkout(t);
  const broken = async () => { throw new Error('gh: not found'); };
  assert.deepEqual(await trustArchives({ root, tree: TREE, packages, receipts, attested: broken }), { trusted: false, reason: 'the queue\'s sign job signed no .release/packed.json' }, 'a check that cannot run signs nothing');
  await assert.rejects(trustArchives({ root, tree: TREE, packages, receipts }), /attested/, 'no check, no trust');
});

test('a signature is gh attestation verify\'s, by exactly release-archives.yml at the queue\'s ref, of the queue\'s commit, on a GitHub-hosted runner', async () => {
  const ref = `refs/heads/${QUEUE_BRANCH}`;
  assert.deepEqual(attestationArgs({ file: '/w/.release/tree', repository: 'Parcha-ai/agentrun', parent: PARENT, ref, bundle: '/t/bundle.json' }), [
    'attestation', 'verify', '/w/.release/tree',
    // The queue run's attestation (queueBundles), not every attestation of the digest: an archive that did not change is the
    // same bytes in every queue run, and so has one attestation per run.
    '--bundle', '/t/bundle.json',
    '--repo', 'Parcha-ai/agentrun',
    // The certificate's whole identity, not --signer-workflow, which matches a prefix of it.
    '--cert-identity', `https://github.com/Parcha-ai/agentrun/.github/workflows/release-archives.yml@${ref}`,
    '--signer-digest', PARENT,
    '--source-digest', PARENT,
    '--source-ref', ref,
    '--deny-self-hosted-runners',
  ]);
  // gh exits 0 only for an attestation that names that workflow, commit and ref: one ci.yml or another workflow signed, of another
  // commit, or none at all, exits 1.
  const ran = [];
  const run = code => async (command, args) => { ran.push([command, ...args]); if (code) throw Object.assign(new Error('Command failed'), { code, stderr: 'Loaded 1 attestation from /t/bundle.json\nError: verifying with issuer "sigstore.dev"\n' }); };
  const by = extra => attestedBy({ repository: 'Parcha-ai/agentrun', parent: PARENT, ref, bundles: ['/t/bundle.json'], ...extra });
  assert.equal(await by({ run: run(0) })('/w/.release/tree'), true);
  assert.equal(await by({ run: run(1) })('/w/.release/tree'), 'gh: Error: verifying with issuer "sigstore.dev"', 'unsigned, or signed by another workflow: gh\'s last word, for the log');
  assert.deepEqual(ran.map(each => each.slice(0, 6)), [['gh', 'attestation', 'verify', '/w/.release/tree', '--bundle', '/t/bundle.json'], ['gh', 'attestation', 'verify', '/w/.release/tree', '--bundle', '/t/bundle.json']], 'once each: gh is not retried');
  for (const missing of [{ parent: '' }, { ref: '' }, { repository: '' }, { bundles: [] }, { bundles: undefined }]) {
    ran.length = 0;
    assert.equal(await by({ run: run(0), ...missing })('/w/.release/tree'), false, `${Object.keys(missing)} unknown: nothing is signed`);
    assert.deepEqual(ran, []);
  }
});

// With more than one bundle naming the run, each is tried in turn, once, until gh verifies the file against one; the refusal said is
// the last bundle's. gh gets the time left of the checks' budget, and none once it is spent: one at a time, sixteen gh hung for their
// whole timeout would take longer than the build they save.
test('each of the run\'s bundles is tried in turn, and gh runs only within the checks\' time budget', async () => {
  const ref = `refs/heads/${QUEUE_BRANCH}`;
  const ran = [];
  const refusing = new Set(['/t/a.json']);
  const run = async (command, args, options) => { ran.push([args[args.indexOf('--bundle') + 1], options.timeout]); if (refusing.has(args[args.indexOf('--bundle') + 1])) throw Object.assign(new Error('Command failed'), { code: 1, stderr: `Error: no ${args[args.indexOf('--bundle') + 1]}\n` }); };
  let at = 1_000;
  const check = attestedBy({ repository: REPO, parent: PARENT, ref, bundles: ['/t/a.json', '/t/b.json'], run, now: () => at, budget: 200_000 });
  assert.equal(await check('/w/.release/tree'), true);
  assert.deepEqual(ran, [['/t/a.json', 120_000], ['/t/b.json', 120_000]]);
  refusing.add('/t/b.json'); ran.length = 0;
  assert.equal(await check('/w/.release/tree'), 'gh: Error: no /t/b.json', 'the last refusal');
  assert.equal(ran.length, 2, 'each bundle once');
  ran.length = 0; at = 151_000;
  await check('/w/.release/tree');
  assert.deepEqual(ran.map(([, timeout]) => timeout), [50_000, 50_000], 'gh gets what is left of the budget');
  ran.length = 0; at = 201_000;
  assert.equal(await check('/w/.release/tree'), 'the signature checks used their 200 s', 'none once it is spent');
  assert.deepEqual(ran, []);
  // The clock starts at the first gh, not when the check is made: the receipts and the archives' sha256 are read before it.
  ran.length = 0; at = 1_000; refusing.clear();
  const later = attestedBy({ repository: REPO, parent: PARENT, ref, bundles: ['/t/a.json'], run, now: () => at, budget: 200_000 });
  at = 101_000;
  assert.equal(await later('/w/.release/tree'), true);
  assert.deepEqual(ran, [['/t/a.json', 120_000]], 'the whole budget is left at the first gh');
  ran.length = 0; at = 281_000;
  await later('/w/.release/tree');
  assert.deepEqual(ran, [['/t/a.json', 20_000]], 'and it runs from there');
});

// The budget is a hard limit: gh is killed with SIGKILL at its timeout, which a child can't trap and then exit 0 after the
// deadline, and a gh killed at its timeout is a refusal, said as such.
test('a gh killed at its timeout is a refusal, and the kill is SIGKILL', async () => {
  const ref = `refs/heads/${QUEUE_BRANCH}`;
  const options = [];
  for (const [killed, said] of [
    [{ killed: true, signal: 'SIGKILL', code: null, stderr: '' }, 'gh: killed (SIGKILL) at its 120 s limit'],
    [{ killed: true, signal: 'SIGTERM', code: null, stderr: 'Loaded 1 attestation from /t/a.json\n' }, 'gh: killed (SIGTERM) at its 120 s limit'],
    [{ killed: false, signal: 'SIGSEGV', code: null, stderr: '' }, 'gh: ended by SIGSEGV'],
  ]) {
    const run = async (command, args, given) => { options.push(given); throw Object.assign(new Error('Command failed'), killed); };
    assert.equal(await attestedBy({ repository: REPO, parent: PARENT, ref, bundles: ['/t/a.json'], run })('/w/.release/tree'), said, JSON.stringify(killed));
  }
  for (const given of options) assert.equal(given.killSignal, 'SIGKILL');
});

test('with a real child that traps SIGTERM, the check ends at the budget', { skip: process.platform === 'win32' }, async () => {
  const ref = `refs/heads/${QUEUE_BRANCH}`;
  // The child ignores SIGTERM and would exit 0 after 5 s: a pass, late, had it been sent SIGTERM.
  const run = (command, args, options) => promisify(execFile)('sh', ['-c', 'trap "" TERM; sleep 5'], options);
  const started = Date.now();
  assert.equal(await attestedBy({ repository: REPO, parent: PARENT, ref, bundles: ['/t/a.json'], run, budget: 1_000 })('/w/.release/tree'), 'gh: killed (SIGKILL) at its 1 s limit');
  assert.ok(Date.now() - started < 4_000, `ended at the limit, not when the child chose to (${Date.now() - started} ms)`);
});

// The queue run's attestation, read once (queueBundles): the bundle whose provenance names the run findPrebuilt chose. That field is
// not one gh verifies, so it only picks which bundle gh checks: gh still requires the whole signer identity at the queue run's ref,
// the tag's parent as signer and source commit, and a GitHub-hosted runner, from findPrebuilt and the tag, never from the bundle.
const REPO = 'Parcha-ai/agentrun';
const invocation = run => `https://github.com/${REPO}/actions/runs/${run}/attempts/1`;
/** An attestation as the API lists it; `cert` stands for what its certificate says (who signed, at which ref and commit). */
const attestation = (run, cert = { ref: `refs/heads/${QUEUE_BRANCH}`, commit: PARENT }, invocationId = invocation(run)) => ({
  repository_id: 1,
  bundle: { mediaType: 'application/vnd.dev.sigstore.bundle.v0.3+json', cert, dsseEnvelope: { payload: Buffer.from(JSON.stringify({ predicate: { runDetails: { metadata: { invocationId } } } })).toString('base64') } },
});

test('the bundles gh checks are the queue run\'s own, chosen by the run findPrebuilt took, from one read of the attestations', async () => {
  const asked = [];
  const listed = { attestations: [attestation(7), attestation(1), attestation(17)] };
  const api = async path => { asked.push(path); return listed; };
  assert.deepEqual(await queueBundles({ repository: REPO, run: 1, digest: 'd'.repeat(64), api }), [listed.attestations[1].bundle]);
  assert.deepEqual(asked, [`attestations/sha256:${'d'.repeat(64)}?per_page=100`]);
  for (const run of [2, 11, '1/attempts', '', undefined]) assert.deepEqual(await queueBundles({ repository: REPO, run, digest: 'd'.repeat(64), api }), [], `run ${run}: no bundle of its own`);
  assert.deepEqual(await queueBundles({ repository: REPO, run: 1, digest: 'd'.repeat(64), api: async () => ({ attestations: [{ bundle: { dsseEnvelope: { payload: 'not base64 json' } } }] }) }), []);
  // The run is digits, and the attempt after it too: a run 'x1' or '1x', or an attempt 'x', names none.
  const odd = { attestations: [attestation('x1'), attestation('1x'), attestation(1, undefined, `https://github.com/${REPO}/actions/runs/1/attempts/x`), attestation(1, undefined, `https://github.com/${REPO}/actions/runs/1/attempts/`)] };
  for (const run of ['x1', '1x', 1]) assert.deepEqual(await queueBundles({ repository: REPO, run, digest: 'd'.repeat(64), api: async () => odd }), [], `run ${run}`);
  // Every bundle naming the run, as listed, up to three: one listed first that names the run but is not its signature (the field is
  // not one gh checks) does not hide the run's own.
  const many = { attestations: [attestation(1, { ref: 'refs/heads/other', commit: 'f'.repeat(40) }), attestation(7), attestation(1), attestation(1, undefined, invocation(1).replace(/1$/, '2')), attestation(1)] };
  assert.deepEqual(await queueBundles({ repository: REPO, run: 1, digest: 'd'.repeat(64), api: async () => many }), [many.attestations[0].bundle, many.attestations[2].bundle, many.attestations[3].bundle]);
});

test('the read of the attestations is retried once, and only once; gh is never retried', async () => {
  let reads = 0;
  const waits = [];
  const flaky = failures => async () => { reads += 1; if (reads <= failures) throw new Error('GitHub answered 502'); return { attestations: [attestation(1)] }; };
  const wait = async () => { waits.push(reads); };
  assert.deepEqual(await queueBundles({ repository: REPO, run: 1, digest: 'd'.repeat(64), api: flaky(1), wait }), [attestation(1).bundle]);
  assert.deepEqual([reads, waits], [2, [1]]);
  reads = 0; waits.length = 0;
  await assert.rejects(queueBundles({ repository: REPO, run: 1, digest: 'd'.repeat(64), api: flaky(2), wait }), /502/);
  assert.deepEqual([reads, waits], [2, [1]], 'two reads at most');
});

// gh, as far as the policy goes: it exits 0 only when the bundle's certificate is release-archives.yml at the --cert-identity ref,
// of the --signer-digest/--source-digest commit, and the --source-ref ref.
const gh = (seen = []) => async (command, args) => {
  seen.push(args);
  const flag = name => args[args.indexOf(name) + 1];
  const { cert } = JSON.parse(readFileSync(flag('--bundle'), 'utf8'));
  const ok = flag('--cert-identity') === `https://github.com/${REPO}/.github/workflows/release-archives.yml@${cert.ref}` && flag('--source-ref') === cert.ref
    && flag('--signer-digest') === cert.commit && flag('--source-digest') === cert.commit && args.includes('--deny-self-hosted-runners');
  if (!ok) throw Object.assign(new Error('Command failed'), { code: 1, stderr: 'Error: verifying with issuer "sigstore.dev"\n' });
};

test('a bundle from another queue run, even one whose provenance names this run, is checked at this run\'s identity and refused: the job builds', async t => {
  const ref = `refs/heads/${QUEUE_BRANCH}`;
  const other = { ref: 'refs/heads/gh-readonly-queue/main/pr-2-' + 'e'.repeat(40), commit: 'f'.repeat(40) };
  for (const [name, listed] of [
    ['its own', [attestation(7, other), attestation(1)]],
    ['its own, after one that names this run with another run\'s certificate', [attestation(1, other), attestation(1)]],
    ['another run\'s certificate under this run\'s provenance', [attestation(1, other)]],
    ['this ref, another commit', [attestation(1, { ref, commit: 'f'.repeat(40) })]],
  ]) {
    const { root, receipts } = checkout(t);
    const bundles = (await queueBundles({ repository: REPO, run: 1, digest: 'd'.repeat(64), api: async () => ({ attestations: listed }) })).map((bundle, at) => {
      const file = join(root, `bundle-${at}.json`);
      writeFileSync(file, JSON.stringify(bundle));
      return file;
    });
    const seen = [];
    const said = await trustArchives({ root, tree: TREE, packages, receipts, attested: attestedBy({ repository: REPO, parent: PARENT, ref, bundles, run: gh(seen) }) });
    if (name.startsWith('its own')) { assert.deepEqual(said, { trusted: true }, name); assert.equal(seen.length, SIGNED.length * bundles.length, name); continue; }
    assert.deepEqual(said, { trusted: false, reason: 'the queue\'s sign job signed no .release/packed.json (gh: Error: verifying with issuer "sigstore.dev")' }, name);
    for (const args of seen) assert.deepEqual([args[args.indexOf('--cert-identity') + 1], args[args.indexOf('--signer-digest') + 1]], [`https://github.com/${REPO}/.github/workflows/release-archives.yml@${ref}`, PARENT], 'the identity is findPrebuilt\'s and the tag\'s, not the bundle\'s');
  }
});

test('anything short of that builds, as before', async t => {
  const a = { name: '@x/a', version: '1.0.0', filename: 'x-a-1.0.0.tgz' };
  for (const [setup, reason] of [
    [{ tree: 'd'.repeat(40) }, `the queue cut the tree ${'d'.repeat(40)}, not this tag's ${TREE}`],
    [{ tree: null }, 'the queue\'s archives say no tree'],
    [{ receipt: { status: 'failed', packages: [] } }, 'the queue\'s smoke of its archives did not pass'],
    [{ receipt: null }, 'the queue\'s smoke left no readable verification.json'],
    [{ packed: null }, 'the queue\'s archives have no packed.json of a pack that finished'],
    [{ packed: { status: 'failed', packages: [] } }, 'the queue\'s archives have no packed.json of a pack that finished'],
    [{ archives: { 'x-a-1.0.0.tgz': Buffer.from('swapped'), 'x-b-1.0.0.tgz': Buffer.from('x') } }, 'the queue\'s archive of @x/a is not the one it verified'],
    [{ archives: {} }, 'the queue\'s archive of @x/a is not the one it verified'],
    // A fragment that reached the tag after the queue's cut: folded here, not in the archive.
    [{ folded: `${CHANGELOG}- A fragment the queue's cut did not have.\n` }, 'the queue\'s archive of @x/a packs another CHANGELOG.md than this checkout\'s folded one'],
    [{ folded: null }, 'the queue\'s archive of @x/a packs another CHANGELOG.md than this checkout\'s folded one'],
  ]) {
    const { root, receipts } = checkout(t, setup);
    assert.deepEqual(await trustArchives({ root, tree: TREE, packages, receipts, attested: signer(root).attested }), { trusted: false, reason }, reason);
  }
  // The smoke passed on other bytes than the pack kept, or the pack and the smoke both lack a package the release publishes.
  const { entries } = checkout(t);
  for (const [setup, reason] of [
    [{ receipt: { status: 'passed', packages: [{ ...a, sha256: '0'.repeat(64) }, entries[1]] } }, 'the queue smoked other archives than the ones it packed'],
    [{ receipt: { status: 'passed', packages: [entries[0]] } }, 'the queue smoked other archives than the ones it packed'],
    [{ receipt: { status: 'passed', packages: [entries[0]] }, packed: { status: 'packed', packages: [entries[0]] } }, 'the queue verified no archive of @x/b'],
  ]) {
    const { root, receipts } = checkout(t, setup);
    assert.deepEqual(await trustArchives({ root, tree: TREE, packages, receipts, attested: signer(root).attested }), { trusted: false, reason }, reason);
  }
  // Archives the queue packed and signed for another cut (the one that releases an earlier commit alone is packed in the same job):
  // another version than this tag's.
  const { root, receipts } = checkout(t);
  assert.deepEqual(await trustArchives({ root, tree: TREE, packages: packages.map(each => ({ ...each, version: '1.0.1' })), receipts, attested: signer(root).attested }), { trusted: false, reason: 'the queue packed @x/a 1.0.0, not this tag\'s 1.0.1' });
});

// The release reads every receipt after the trust step (the audit report for its notes, the preflight's checks): a missing one would
// fail the release with nothing built, where any other gap builds.
test('the queue\'s archives are taken only with all four receipts of its smoke: one missing builds', async t => {
  for (const file of RECEIPT_FILES) {
    const { root, receipts } = checkout(t, { missing: [file] });
    const reason = file === 'verification.json' ? 'the queue\'s smoke left no readable verification.json' : `the queue's smoke kept no ${file}`;
    assert.deepEqual(await trustArchives({ root, tree: TREE, packages, receipts, attested: signer(root).attested }), { trusted: false, reason }, file);
  }
});

// Each receipt is read as the release reads it later (the preflight compares npm-audit.json's counts with the verification's, the
// notes take the advisories): one there but unreadable would fail the release with nothing built, as a missing one would.
test('the smoke\'s receipts are taken only as the release reads them: a malformed or mismatched one builds', async t => {
  for (const [smoke, reason] of [
    [{ 'npm-audit.json': '{"metadata":' }, 'the queue\'s smoke kept an npm-audit.json that is not its verification\'s audit'],
    [{ 'npm-audit.json': '[]' }, 'the queue\'s smoke kept an npm-audit.json that is not its verification\'s audit'],
    [{ 'npm-audit.json': JSON.stringify({ metadata: { vulnerabilities: { ...AUDIT, high: 1, total: 2 } } }) }, 'the queue\'s smoke kept an npm-audit.json that is not its verification\'s audit'],
    [{ 'audit-advisories.md': '' }, 'the queue\'s smoke kept an empty audit-advisories.md'],
    [{ 'audit-advisories.md': ' \n' }, 'the queue\'s smoke kept an empty audit-advisories.md'],
    [{ 'source-consumer.json': 'not json' }, 'the queue\'s smoke kept a source-consumer.json of no source check that passed'],
    [{ 'source-consumer.json': '{"status":"failed"}' }, 'the queue\'s smoke kept a source-consumer.json of no source check that passed'],
  ]) {
    const { root, receipts } = checkout(t, { smoke });
    assert.deepEqual(await trustArchives({ root, tree: TREE, packages, receipts, attested: signer(root).attested }), { trusted: false, reason }, JSON.stringify(smoke));
  }
  // Counts the preflight's checkReleaseAudit (as the release runs it, AGENTRUN_AUDIT=report) refuses, though both receipts agree:
  // taken, they would fail the release with nothing built.
  for (const vulnerabilities of [{}, { ...AUDIT, high: undefined }]) {
    const { root, receipts } = checkout(t, { receipt: { status: 'passed', packages: checkout(t).entries, audit: { vulnerabilities } }, smoke: { 'npm-audit.json': JSON.stringify({ metadata: { vulnerabilities } }) } });
    const said = await trustArchives({ root, tree: TREE, packages, receipts, attested: signer(root).attested });
    assert.equal(said.trusted, false, JSON.stringify(vulnerabilities));
    assert.match(said.reason, /^the release would refuse the queue's audit \(.*dependency advisories block publication/, JSON.stringify(vulnerabilities));
  }
  // A critical advisory no exception accepts: the release reports it and goes on (AGENTRUN_AUDIT=report), so the archives are taken.
  {
    const vulnerabilities = { info: 0, low: 0, moderate: 0, high: 0, critical: 1, total: 1 };
    const advisory = { severity: 'critical', nodes: ['node_modules/brace-expansion'], via: [{ url: 'https://github.com/advisories/GHSA-qhr7-859c-m2p7', severity: 'critical' }] };
    const { root, receipts } = checkout(t, { receipt: { status: 'passed', packages: checkout(t).entries, audit: { vulnerabilities } }, smoke: { 'npm-audit.json': JSON.stringify({ vulnerabilities: { 'brace-expansion': advisory }, metadata: { vulnerabilities } }) } });
    assert.deepEqual(await trustArchives({ root, tree: TREE, packages, receipts, attested: signer(root).attested }), { trusted: true }, 'reported, as the release does');
  }
  const { root, receipts } = checkout(t, { receipt: { status: 'passed', packages: checkout(t).entries, audit: undefined } });
  assert.deepEqual(await trustArchives({ root, tree: TREE, packages, receipts, attested: signer(root).attested }), { trusted: false, reason: 'the queue\'s smoke kept an npm-audit.json that is not its verification\'s audit' }, 'a verification with no audit counts');
});

test('only the smoke\'s receipts join the archives: nothing else of its artifact reaches .release/', async t => {
  const { root, receipts } = checkout(t);
  mkdirSync(join(receipts, 'packages'));
  writeFileSync(join(receipts, 'packages', 'x-a-1.0.0.tgz'), 'other bytes');
  writeFileSync(join(receipts, 'packed.json'), '{}');
  writeFileSync(join(receipts, 'tree'), 'e'.repeat(40));
  const before = readFileSync(join(root, '.release', 'packages', 'x-a-1.0.0.tgz'));
  adoptReceipts({ root, receipts });
  assert.deepEqual(RECEIPT_FILES, ['verification.json', 'npm-audit.json', 'audit-advisories.md', 'source-consumer.json']);
  assert.deepEqual(readdirSync(join(root, '.release')).sort(), ['audit-advisories.md', 'npm-audit.json', 'packages', 'packed.json', 'source-consumer.json', 'tree', 'verification.json'], 'the four receipts, and nothing else of the artifact');
  assert.deepEqual(readFileSync(join(root, '.release', 'packages', 'x-a-1.0.0.tgz')), before);
  assert.equal(readFileSync(join(root, '.release', 'tree'), 'utf8'), `${TREE}\n`);
  assert.equal(existsSync(join(root, '.release', 'verification.json')), true);
});

// At upload (checkArchive): the archive the publish step would upload is the one the plan names and the receipt verified, by sha256.
function planned(t, { plan } = {}) {
  const made = checkout(t);
  adoptReceipts(made);
  const packages = plan ?? made.entries.map((entry, at) => ({ ...entry, directory: ['a', 'b'][at] }));
  writeFileSync(join(made.root, '.release', 'release-plan.json'), JSON.stringify({ status: 'passed', packages }));
  return made;
}

test('the archive a package would upload is the one the release verified: the plan\'s and the receipt\'s sha256 both', async t => {
  const { root } = planned(t);
  assert.equal(checkArchive({ root, directory: 'a' }), 'x-a-1.0.0.tgz');
  writeFileSync(join(root, '.release', 'packages', 'x-b-1.0.0.tgz'), 'other bytes');
  assert.throws(() => checkArchive({ root, directory: 'b' }), /The archive of @x\/b, x-b-1\.0\.0\.tgz, is not the one the release verified: sha256 [0-9a-f]{64}, verified [0-9a-f]{64}/);
  assert.throws(() => checkArchive({ root, directory: 'c' }), /The release plan names no package c/);
});

test('a plan whose sha256 is not the receipt\'s is refused, whichever matches the file', async t => {
  const { root } = planned(t, { plan: [{ name: '@x/a', directory: 'a', filename: 'x-a-1.0.0.tgz', sha256: '0'.repeat(64) }] });
  assert.throws(() => checkArchive({ root, directory: 'a' }), /The archive of @x\/a, x-a-1\.0\.0\.tgz, is not the one the release verified/);
  rmSync(join(root, '.release', 'verification.json'));
  assert.throws(() => checkArchive({ root, directory: 'a' }), /ENOENT/);
});
