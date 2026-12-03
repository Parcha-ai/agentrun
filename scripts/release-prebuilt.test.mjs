// Which merge queue archives a release takes (scripts/release-prebuilt.mjs): only those of a ci.yml merge_group run of exactly the
// tag's one parent, once its release-archives job passed, named for the tag's tree; anything else builds them in the verify job.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { packPackage } from './pack-packages.mjs';
import { artifactName, findPrebuilt, JOB, matchArchives, waitMinutes } from './release-prebuilt.mjs';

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

// The verify job's own build against the queue's archives (matchArchives): a checkout of packages a and b, the queue's .release/.
function checkout(t, { receipt, archives } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'release-prebuilt-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bytes = { a: Buffer.from('archive of a'), b: Buffer.from('archive of b') };
  const sha = data => createHash('sha256').update(data).digest('hex');
  for (const name of ['a', 'b']) {
    mkdirSync(join(root, 'packages', name), { recursive: true });
    writeFileSync(join(root, 'packages', name, 'package.json'), JSON.stringify({ name: `@x/${name}`, version: '1.0.0' }));
  }
  mkdirSync(join(root, 'packages', 'docs'));
  mkdirSync(join(root, '.release', 'packages'), { recursive: true });
  const files = archives ?? { 'x-a-1.0.0.tgz': bytes.a, 'x-b-1.0.0.tgz': bytes.b };
  for (const [file, data] of Object.entries(files)) writeFileSync(join(root, '.release', 'packages', file), data);
  const listed = receipt !== undefined ? receipt : { status: 'passed', packages: [{ name: '@x/a', filename: 'x-a-1.0.0.tgz', sha256: sha(bytes.a) }, { name: '@x/b', filename: 'x-b-1.0.0.tgz', sha256: sha(bytes.b) }] };
  if (listed !== null) writeFileSync(join(root, '.release', 'verification.json'), JSON.stringify(listed));
  const packed = [];
  const pack = (here = bytes) => async directory => { packed.push(basename(directory)); return here[basename(directory)]; };
  return { root, bytes, packed, pack };
}

test('the queue\'s archives are taken when this build packs every one of them byte for byte', async t => {
  const { root, packed, pack } = checkout(t);
  assert.deepEqual(await matchArchives({ root, pack: pack() }), { matched: true });
  assert.deepEqual(packed, ['a', 'b'], 'every package the receipt lists is packed here');
});

test('a package this build packs differently, or a queue archive that is not the one verified, is no match', async t => {
  const one = checkout(t);
  assert.deepEqual(await matchArchives({ root: one.root, pack: one.pack({ ...one.bytes, b: Buffer.from('built here') }) }), { matched: false, reason: '@x/b packed here differs from the queue\'s verified archive' });
  const changed = checkout(t, { archives: { 'x-a-1.0.0.tgz': Buffer.from('archive of a'), 'x-b-1.0.0.tgz': Buffer.from('swapped') } });
  assert.deepEqual(await matchArchives({ root: changed.root, pack: changed.pack() }), { matched: false, reason: 'the queue\'s archive of @x/b is not the one it verified' });
  const gone = checkout(t, { archives: { 'x-a-1.0.0.tgz': Buffer.from('archive of a') } });
  assert.deepEqual(await matchArchives({ root: gone.root, pack: gone.pack() }), { matched: false, reason: 'the queue\'s archive of @x/b is not the one it verified' });
});

test('no receipt, one that did not pass or lists nothing, or a package this checkout lacks, is no match, and nothing is packed', async t => {
  for (const [receipt, reason] of [
    [null, 'the queue\'s archives have no readable verification.json'],
    [{ status: 'failed', packages: [{ name: '@x/a', filename: 'x-a-1.0.0.tgz', sha256: '0' }] }, 'the queue\'s verification did not pass'],
    [{ status: 'passed', packages: [] }, 'the queue\'s verification did not pass'],
    [{ status: 'passed', packages: [{ name: '@x/c', filename: 'x-c-1.0.0.tgz', sha256: '0' }] }, '@x/c is not a package of this checkout'],
  ]) {
    const { root, packed, pack } = checkout(t, { receipt });
    assert.deepEqual(await matchArchives({ root, pack: pack() }), { matched: false, reason });
    assert.deepEqual(packed, []);
  }
});

/** A pack stage that lays other bytes than the package's own folder holds (fixtures/pack-stage.mjs). */
const STAGER = fileURLToPath(new URL('./fixtures/pack-stage.mjs', import.meta.url));

test('a package with a pack stage is matched by the staged archive the queue verified, not by a pack of its own folder', async t => {
  const root = mkdtempSync(join(tmpdir(), 'release-prebuilt-staged-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'packages', 'staged');
  mkdirSync(join(cwd, 'dist'), { recursive: true });
  mkdirSync(join(cwd, 'scripts'));
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: '@x/staged', version: '1.0.0', files: ['dist'] }));
  writeFileSync(join(cwd, 'dist', 'index.js'), 'export const fixture = true;\n');
  copyFileSync(STAGER, join(cwd, 'scripts', 'pack-stage.mjs'));
  mkdirSync(join(root, '.release', 'packages'), { recursive: true });
  const packed = await packPackage(root, 'staged', join(root, '.release', 'packages'));
  const sha256 = createHash('sha256').update(readFileSync(join(root, '.release', 'packages', packed.filename))).digest('hex');
  writeFileSync(join(root, '.release', 'verification.json'), JSON.stringify({ status: 'passed', packages: [{ name: '@x/staged', filename: packed.filename, sha256 }] }));
  assert.deepEqual(await matchArchives({ root }), { matched: true });
});
