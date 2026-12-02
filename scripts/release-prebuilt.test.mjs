// Which merge queue archives a release takes (scripts/release-prebuilt.mjs): only those of a ci.yml merge_group run of exactly the
// tag's one parent, once its release-archives job passed, named for the tag's tree; anything else builds them in the publish job.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { artifactName, findPrebuilt, JOB } from './release-prebuilt.mjs';

const PARENT = 'a'.repeat(40);
const TREE = 'b'.repeat(40);
const queueRun = (id, extra = {}) => ({ id, head_sha: PARENT, event: 'merge_group', path: '.github/workflows/ci.yml', head_branch: `gh-readonly-queue/main/pr-1-${'c'.repeat(40)}`, created_at: `2026-12-02T07:0${id % 10}:00Z`, ...extra });

/** An API over fixed answers: `jobs` is a list of the job states read in turn (the last one repeats). Records every path read. */
function fake({ runs = [queueRun(1)], jobs = [{ status: 'completed', conclusion: 'success' }], artifacts = [{ name: artifactName(TREE), expired: false }] } = {}) {
  const read = [];
  let turn = 0;
  const api = async path => {
    read.push(path);
    if (path.startsWith('actions/workflows/ci.yml/runs?')) return { workflow_runs: runs };
    if (/^actions\/runs\/\d+\/jobs\?/.test(path)) { const job = jobs[Math.min(turn, jobs.length - 1)]; turn += 1; return { jobs: [{ name: 'verify' , status: 'completed', conclusion: 'success' }, { name: JOB, ...job }] }; }
    if (/^actions\/runs\/\d+\/artifacts\?/.test(path)) return { artifacts };
    throw new Error(`unexpected read ${path}`);
  };
  return { api, read };
}

const clock = () => { let at = 0; return { now: () => at, wait: async ms => { at += ms; } }; };

test('the queue run of the tag\'s parent that built this tree\'s archives is the one taken', async () => {
  const { api, read } = fake();
  assert.deepEqual(await findPrebuilt({ tree: TREE, parents: [PARENT], api, ...clock() }), { found: true, run: 1, artifact: `release-archives-${TREE}` });
  assert.equal(read[0], `actions/workflows/ci.yml/runs?event=merge_group&head_sha=${PARENT}&per_page=20`);
  assert.equal(read.at(-1), `actions/runs/1/artifacts?name=release-archives-${TREE}&per_page=10`);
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

test('only a ci.yml merge_group run on main\'s queue of exactly the parent counts, the newest of them', async () => {
  const others = [
    queueRun(2, { event: 'pull_request' }),
    queueRun(3, { path: '.github/workflows/release.yml' }),
    queueRun(4, { head_sha: 'e'.repeat(40) }),
    queueRun(5, { head_branch: 'gh-readonly-queue/other/pr-1' }),
    queueRun(6, { head_branch: null }),
  ];
  assert.deepEqual(await findPrebuilt({ tree: TREE, parents: [PARENT], api: fake({ runs: others }).api, ...clock() }), { found: false, reason: `no merge queue run of ${PARENT}` });
  const { api, read } = fake({ runs: [...others, queueRun(7), queueRun(8, { created_at: '2026-12-02T07:30:00Z' })] });
  assert.equal((await findPrebuilt({ tree: TREE, parents: [PARENT], api, ...clock() })).run, 8);
  assert.ok(read.includes('actions/runs/8/jobs?per_page=100'));
});

test('a release-archives job still running is waited for, and its archives taken once it passed', async () => {
  const { api, read } = fake({ jobs: [{ status: 'queued' }, { status: 'in_progress' }, { status: 'completed', conclusion: 'success' }] });
  const time = clock();
  const said = await findPrebuilt({ tree: TREE, parents: [PARENT], api, ...time, deadline: 12 * 60_000, every: 15_000 });
  assert.equal(said.found, true);
  assert.equal(time.now(), 30_000, 'two waits of 15 s');
  assert.equal(read.filter(path => path.includes('/jobs?')).length, 3);
});

test('a job still running at the deadline, one that did not pass, or none at all leaves the publish job to build', async () => {
  const time = clock();
  const late = await findPrebuilt({ tree: TREE, parents: [PARENT], api: fake({ jobs: [{ status: 'in_progress' }] }).api, ...time, deadline: 60_000, every: 15_000 });
  assert.deepEqual(late, { found: false, reason: `${JOB} in the merge queue run 1 of ${PARENT} was still in_progress at the deadline` });
  assert.ok(time.now() <= 60_000, 'it does not wait past the deadline');
  for (const conclusion of ['failure', 'cancelled', 'skipped']) {
    const { api, read } = fake({ jobs: [{ status: 'completed', conclusion }] });
    assert.deepEqual(await findPrebuilt({ tree: TREE, parents: [PARENT], api, ...clock() }), { found: false, reason: `${JOB} in the merge queue run 1 of ${PARENT} concluded ${conclusion}` });
    assert.ok(!read.some(path => path.includes('/artifacts?')), 'no artifact of a job that did not pass is read');
  }
  const none = async path => (path.includes('/jobs?') ? { jobs: [{ name: 'verify', status: 'completed', conclusion: 'success' }] } : fake().api(path));
  assert.deepEqual(await findPrebuilt({ tree: TREE, parents: [PARENT], api: none, ...clock() }), { found: false, reason: `the merge queue run 1 of ${PARENT} has no ${JOB} job` });
});

test('archives of another tree, or expired ones, are not this tag\'s', async () => {
  for (const artifacts of [[], [{ name: artifactName('f'.repeat(40)), expired: false }], [{ name: artifactName(TREE), expired: true }], [{ name: artifactName(TREE) }]]) {
    const said = await findPrebuilt({ tree: TREE, parents: [PARENT], api: fake({ artifacts }).api, ...clock() });
    assert.deepEqual(said, { found: false, reason: `the merge queue run 1 of ${PARENT} kept no release-archives-${TREE}: its cut was another tree` });
  }
});
