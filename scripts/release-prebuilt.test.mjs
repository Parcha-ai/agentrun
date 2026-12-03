// Which merge queue archives a release takes (scripts/release-prebuilt.mjs): only those of a ci.yml merge_group run of exactly the
// tag's one parent, once its release-archives job passed, named for the tag's tree; anything else builds them in the verify job.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { artifactName, checkArchive, findPrebuilt, JOB, trustArchives, waitMinutes } from './release-prebuilt.mjs';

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

test('a job still running at the deadline, one that did not pass, or none at all leaves the verify job to build', async () => {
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

test('archives of another tree, or expired ones, are not this tag\'s', async () => {
  for (const artifacts of [[], [{ name: artifactName('f'.repeat(40)), expired: false }], [{ name: artifactName(TREE), expired: true }], [{ name: artifactName(TREE) }]]) {
    const said = await findPrebuilt({ tree: TREE, parents: [PARENT], api: fake({ artifacts }).api, ...clock() });
    assert.deepEqual(said, { found: false, reason: `the merge queue run 1 of ${PARENT} kept no release-archives-${TREE}: its cut was another tree` });
  }
});

// A checkout of packages a and b, with the queue's .release/ in it.
function checkout(t, { receipt, archives } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'release-prebuilt-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bytes = { a: Buffer.from('archive of a'), b: Buffer.from('archive of b') };
  const sha = data => createHash('sha256').update(data).digest('hex');
  for (const name of ['a', 'b']) {
    mkdirSync(join(root, 'packages', name), { recursive: true });
    writeFileSync(join(root, 'packages', name, 'package.json'), JSON.stringify({ name: `@x/${name}`, version: '1.0.0' }));
  }
  mkdirSync(join(root, '.release', 'packages'), { recursive: true });
  const files = archives ?? { 'x-a-1.0.0.tgz': bytes.a, 'x-b-1.0.0.tgz': bytes.b };
  for (const [file, data] of Object.entries(files)) writeFileSync(join(root, '.release', 'packages', file), data);
  const listed = receipt !== undefined ? receipt : { status: 'passed', packages: [{ name: '@x/a', filename: 'x-a-1.0.0.tgz', sha256: sha(bytes.a) }, { name: '@x/b', filename: 'x-b-1.0.0.tgz', sha256: sha(bytes.b) }] };
  if (listed !== null) writeFileSync(join(root, '.release', 'verification.json'), JSON.stringify(listed));
  return { root, bytes };
}

// Before any build (trustArchives): the queue's archives are taken without one only when its receipt passed, names every package the
// release publishes, each archive is the one it verified, and the tree it cut is this tag's. Anything else builds, as before.
function queued(t, { tree = TREE, receipt, archives } = {}) {
  const made = checkout(t, { receipt, archives });
  if (tree !== null) writeFileSync(join(made.root, '.release', 'tree'), `${tree}\n`);
  return made;
}

test('the queue\'s archives are taken before any build when its receipt passed, lists every release package, each archive is the one it verified, and its tree is the tag\'s', async t => {
  const { root } = queued(t);
  assert.deepEqual(trustArchives({ root, tree: TREE, packages: ['@x/a', '@x/b'] }), { trusted: true });
});

test('anything short of that builds, as before: another tree, no tree, a package missing, an archive swapped or gone, a receipt that did not pass', async t => {
  const sha = data => createHash('sha256').update(data).digest('hex');
  for (const [setup, reason] of [
    [{ tree: 'd'.repeat(40) }, `the queue cut the tree ${'d'.repeat(40)}, not this tag's ${TREE}`],
    [{ tree: null }, 'the queue\'s archives say no tree'],
    [{ receipt: { status: 'passed', packages: [{ name: '@x/a', filename: 'x-a-1.0.0.tgz', sha256: sha(Buffer.from('archive of a')) }] } }, 'the queue verified no archive of @x/b'],
    [{ archives: { 'x-a-1.0.0.tgz': Buffer.from('archive of a'), 'x-b-1.0.0.tgz': Buffer.from('swapped') } }, 'the queue\'s archive of @x/b is not the one it verified'],
    [{ archives: { 'x-a-1.0.0.tgz': Buffer.from('archive of a') } }, 'the queue\'s archive of @x/b is not the one it verified'],
    [{ receipt: { status: 'failed', packages: [] } }, 'the queue\'s verification did not pass'],
    [{ receipt: null }, 'the queue\'s archives have no readable verification.json'],
  ]) {
    const { root } = queued(t, setup);
    assert.deepEqual(trustArchives({ root, tree: TREE, packages: ['@x/a', '@x/b'] }), { trusted: false, reason }, reason);
  }
});

// At upload (checkArchive): the archive the publish step would upload is the one the plan names and the receipt verified, by sha256.
function planned(t, { plan } = {}) {
  const made = checkout(t);
  const sha = data => createHash('sha256').update(data).digest('hex');
  const packages = plan ?? [{ name: '@x/a', directory: 'a', filename: 'x-a-1.0.0.tgz', sha256: sha(made.bytes.a) }, { name: '@x/b', directory: 'b', filename: 'x-b-1.0.0.tgz', sha256: sha(made.bytes.b) }];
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
