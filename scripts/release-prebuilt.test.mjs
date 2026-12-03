// Which merge queue archives a release takes (scripts/release-prebuilt.mjs): only those of a ci.yml merge_group run of exactly the
// tag's one parent, once its release-archives and release-smoke jobs passed, named for the tag's tree and kept by release-archives
// itself, with the smoke's receipts; anything else builds them in the verify job.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { adoptReceipts, artifactName, checkArchive, findPrebuilt, JOB, RECEIPT_FILES, receiptName, SMOKE_JOB, trustArchives, waitMinutes } from './release-prebuilt.mjs';

const PARENT = 'a'.repeat(40);
const TREE = 'b'.repeat(40);
const queueRun = (id, extra = {}) => ({ id, head_sha: PARENT, event: 'merge_group', path: '.github/workflows/ci.yml', head_branch: `gh-readonly-queue/main/pr-1-${'c'.repeat(40)}`, created_at: `2026-12-02T07:0${id % 10}:00Z`, ...extra });

const ENDED = '2026-12-02T07:20:00Z';
const passed = { status: 'completed', conclusion: 'success', completed_at: ENDED };
const kept = { name: artifactName(TREE), expired: false, created_at: '2026-12-02T07:19:30Z' };
const receipts = { name: receiptName(TREE), expired: false, created_at: '2026-12-02T07:26:00Z' };

/** An API over fixed answers: `jobs` and `smoke` are lists of release-archives' and release-smoke's states read in turn (the last
 *  one repeats), null for a run without that job. Records every path read. */
function fake({ runs = [queueRun(1)], jobs = [passed], smoke = [{ ...passed, completed_at: '2026-12-02T07:26:10Z' }], artifacts = [kept, receipts] } = {}) {
  const read = [];
  let turn = 0;
  const api = async path => {
    read.push(path);
    if (path.startsWith('actions/workflows/ci.yml/runs?')) return { workflow_runs: runs };
    if (/^actions\/runs\/\d+\/jobs\?/.test(path)) {
      const [job, smoked] = [jobs, smoke].map(states => states[Math.min(turn, states.length - 1)]);
      turn += 1;
      return { jobs: [{ name: 'verify', status: 'completed', conclusion: 'success' }, ...(job ? [{ name: JOB, ...job }] : []), ...(smoked ? [{ name: SMOKE_JOB, ...smoked }] : [])] };
    }
    if (/^actions\/runs\/\d+\/artifacts\?/.test(path)) return { artifacts };
    throw new Error(`unexpected read ${path}`);
  };
  return { api, read };
}

const clock = () => { let at = 0; return { now: () => at, wait: async ms => { at += ms; } }; };

test('the queue run of the tag\'s parent that built and smoked this tree\'s archives is the one taken', async () => {
  const { api, read } = fake();
  assert.deepEqual(await findPrebuilt({ tree: TREE, parents: [PARENT], api, ...clock() }), { found: true, run: 1, artifact: `release-archives-${TREE}`, receipt: `release-receipt-${TREE}` });
  assert.equal(read[0], `actions/workflows/ci.yml/runs?event=merge_group&head_sha=${PARENT}&per_page=20`);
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

test('release-archives and release-smoke still running are waited for, and the archives taken once both passed', async () => {
  const { api, read } = fake({ jobs: [{ status: 'queued' }, { status: 'in_progress' }, passed], smoke: [{ status: 'waiting' }, { status: 'waiting' }, { status: 'in_progress' }, passed] });
  const time = clock();
  const said = await findPrebuilt({ tree: TREE, parents: [PARENT], api, ...time, deadline: 12 * 60_000, every: 15_000 });
  assert.equal(said.found, true);
  assert.equal(time.now(), 45_000, 'three waits of 15 s: the smoke ends last');
  assert.equal(read.filter(path => path.includes('/jobs?')).length, 4);
});

test('a job still running at the deadline, one that did not pass, or none at all leaves the verify job to build', async () => {
  for (const [states, name] of [[{ jobs: [{ status: 'in_progress' }] }, JOB], [{ smoke: [{ status: 'in_progress' }] }, SMOKE_JOB]]) {
    const time = clock();
    const late = await findPrebuilt({ tree: TREE, parents: [PARENT], api: fake(states).api, ...time, deadline: 60_000, every: 15_000 });
    assert.deepEqual(late, { found: false, reason: `${name} in the merge queue run 1 of ${PARENT} was still in_progress at the deadline` });
    assert.ok(time.now() <= 60_000, 'it does not wait past the deadline');
  }
  for (const conclusion of ['failure', 'cancelled', 'skipped']) {
    for (const [states, name] of [[{ jobs: [{ status: 'completed', conclusion }] }, JOB], [{ smoke: [{ status: 'completed', conclusion }] }, SMOKE_JOB]]) {
      const { api, read } = fake(states);
      assert.deepEqual(await findPrebuilt({ tree: TREE, parents: [PARENT], api, ...clock() }), { found: false, reason: `${name} in the merge queue run 1 of ${PARENT} concluded ${conclusion}` });
      assert.ok(!read.some(path => path.includes('/artifacts?')), 'no artifact of a job that did not pass is read');
    }
  }
  for (const [states, name] of [[{ jobs: [null] }, JOB], [{ smoke: [null] }, SMOKE_JOB]]) {
    assert.deepEqual(await findPrebuilt({ tree: TREE, parents: [PARENT], api: fake(states).api, ...clock() }), { found: false, reason: `the merge queue run 1 of ${PARENT} has no ${name} job` });
  }
});

test('the archives are taken only as release-archives kept them: an artifact of that name made after it ended is refused', async () => {
  const at = created_at => findPrebuilt({ tree: TREE, parents: [PARENT], api: fake({ artifacts: [{ ...kept, created_at }, receipts] }).api, ...clock() });
  assert.equal((await at(ENDED)).found, true, 'made as it ended');
  // release-smoke, or any later job of the run, uploading over it with overwrite.
  for (const created_at of ['2026-12-02T07:20:01Z', undefined, 'soon']) {
    assert.deepEqual(await at(created_at), { found: false, reason: `release-archives-${TREE} in the merge queue run 1 of ${PARENT} was made at ${created_at}, not by ${JOB} (it ended at ${ENDED})` });
  }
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

test('archives of another tree, or expired ones, are not this tag\'s', async () => {
  for (const artifacts of [[receipts], [{ ...kept, name: artifactName('f'.repeat(40)) }, receipts], [{ ...kept, expired: true }, receipts], [{ name: artifactName(TREE) }, receipts]]) {
    const said = await findPrebuilt({ tree: TREE, parents: [PARENT], api: fake({ artifacts }).api, ...clock() });
    assert.deepEqual(said, { found: false, reason: `the merge queue run 1 of ${PARENT} kept no release-archives-${TREE}: its cut was another tree` });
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
  execFileSync('tar', ['-czf', join(staging, 'out.tgz'), '-C', staging, 'package']);
  return readFileSync(join(staging, 'out.tgz'));
}

function checkout(t, { tree = TREE, packed, receipt, archives, folded = CHANGELOG } = {}) {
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
  const entries = [{ name: '@x/a', filename: 'x-a-1.0.0.tgz', sha256: sha(bytes.a) }, { name: '@x/b', filename: 'x-b-1.0.0.tgz', sha256: sha(bytes.b) }];
  const write = (file, value) => { if (value !== null) writeFileSync(file, JSON.stringify(value)); };
  write(join(root, '.release', 'packed.json'), packed !== undefined ? packed : { status: 'packed', packages: entries });
  write(join(smoked, 'verification.json'), receipt !== undefined ? receipt : { status: 'passed', packages: entries });
  writeFileSync(join(smoked, 'audit-advisories.md'), 'No advisories.\n');
  if (tree !== null) writeFileSync(join(root, '.release', 'tree'), `${tree}\n`);
  return { root, receipts: smoked, bytes, entries };
}

const packages = [{ name: '@x/a', directory: 'a' }, { name: '@x/b', directory: 'b' }];

// Before any build (trustArchives): the queue's archives are taken without one only when its smoke passed on the very archives it
// packed, every package the release publishes among them, each archive is the one listed and packs this checkout's folded changelog,
// and the tree it cut is this tag's. Anything else builds, as before.
test('the queue\'s archives are taken before any build when its smoke passed on the archives it packed, each the one listed, with this checkout\'s changelog, of the tag\'s tree', async t => {
  const { root, receipts } = checkout(t);
  assert.deepEqual(trustArchives({ root, tree: TREE, packages, receipts }), { trusted: true });
});

test('anything short of that builds, as before', async t => {
  const a = { name: '@x/a', filename: 'x-a-1.0.0.tgz' };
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
    assert.deepEqual(trustArchives({ root, tree: TREE, packages, receipts }), { trusted: false, reason }, reason);
  }
  // The smoke passed on other bytes than the pack kept, or the pack and the smoke both lack a package the release publishes.
  const { entries } = checkout(t);
  for (const [setup, reason] of [
    [{ receipt: { status: 'passed', packages: [{ ...a, sha256: '0'.repeat(64) }, entries[1]] } }, 'the queue smoked other archives than the ones it packed'],
    [{ receipt: { status: 'passed', packages: [entries[0]] } }, 'the queue smoked other archives than the ones it packed'],
    [{ receipt: { status: 'passed', packages: [entries[0]] }, packed: { status: 'packed', packages: [entries[0]] } }, 'the queue verified no archive of @x/b'],
  ]) {
    const { root, receipts } = checkout(t, setup);
    assert.deepEqual(trustArchives({ root, tree: TREE, packages, receipts }), { trusted: false, reason }, reason);
  }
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
  assert.deepEqual(readdirSync(join(root, '.release')).sort(), ['audit-advisories.md', 'packages', 'packed.json', 'tree', 'verification.json'], 'the receipts it kept; npm-audit.json and source-consumer.json were not among them');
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
