// How long npm takes to show a dist-tag move (scripts/release-tag-move.mjs): a throwaway tag added to the version the release
// uploaded, both packuments read until they show it, then the tag removed; a refused add is the result, and it never fails a release.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { ABBREVIATED, FULL, main, moveSummary, probeTag, refusal, tagMove } from './release-tag-move.mjs';

const REGISTRY = 'https://registry.test/';
const NAME = '@scope/launcher';
const VERSION = '0.4.9';
const TAG = 'probe-77-1';
const FORBIDDEN = 'npm error code E403\nnpm error 403 Forbidden - PUT https://registry.npmjs.org/-/package/@scope%2flauncher/dist-tags/probe-77-1 - You do not have permission\n';

/**
 * A clock that moves only when the script waits, a stub `npm dist-tag` that records its calls (each add or rm answers as `answers`
 * says), and a registry whose packuments show the tag once the add ran and `reads[accept]` reads of that packument came after it.
 */
function world({ add = { code: 0, output: '+probe-77-1: @scope/launcher@0.4.9\n' }, rm = { code: 0, output: '-probe-77-1: @scope/launcher@0.4.9\n' }, reads = { abbreviated: 1, full: 3 } } = {}) {
  let clock = Date.parse('2026-12-03T03:00:00.000Z');
  const events = [];
  let added = false;
  const seen = { abbreviated: 0, full: 0 };
  const distTag = async args => {
    events.push(`npm dist-tag ${args.join(' ')}`);
    clock += 1_500;
    if (args[0] === 'add') { added = add.code === 0; return add; }
    return rm;
  };
  const fetchImpl = async (url, options) => {
    assert.equal(url, `${REGISTRY}${encodeURIComponent(NAME)}`);
    const kind = options.headers.accept === ABBREVIATED ? 'abbreviated' : options.headers.accept === FULL ? 'full' : 'other';
    events.push(`read ${kind}`);
    if (added) seen[kind] += 1;
    const tags = added && seen[kind] >= reads[kind] ? { latest: VERSION, [TAG]: VERSION } : { latest: VERSION };
    return Response.json({ name: NAME, 'dist-tags': tags });
  };
  return { events, distTag, fetchImpl, now: () => clock, wait: async ms => { clock += ms; }, registry: REGISTRY };
}

test('the probe tag is the run and attempt, never something npm reads as a version or range', () => {
  assert.equal(probeTag({ GITHUB_RUN_ID: '47019279631', GITHUB_RUN_ATTEMPT: '2' }), 'probe-47019279631-2');
  assert.equal(probeTag({}), 'probe-local-1');
});

test('a failed npm dist-tag reads as forbidden (E403), unauthorized (E401) or failed', () => {
  assert.equal(refusal(FORBIDDEN), 'forbidden');
  assert.equal(refusal('npm error code E401\nnpm error 401 Unauthorized'), 'unauthorized');
  assert.equal(refusal('npm error code ETIMEDOUT'), 'failed');
});

test('a move is added, read from both packuments every 2 s until each shows it, then removed; the lags count from the add', async () => {
  const w = world({ reads: { abbreviated: 1, full: 3 } });
  const result = await tagMove({ name: NAME, version: VERSION, tag: TAG, ...w });
  assert.equal(result.added, 'added');
  assert.equal(result.removed, 'removed');
  assert.equal(result.addEnded, '2026-12-03T03:00:01.500Z');
  assert.equal(result.lagAbbreviatedMs, 0, 'the first read after the add showed it');
  assert.equal(result.lagFullMs, 4_000, 'the third read, two waits of 2 s later');
  assert.equal(result.abbreviatedShown, '2026-12-03T03:00:01.500Z');
  assert.equal(result.fullShown, '2026-12-03T03:00:05.500Z');
  assert.deepEqual(w.events, [
    `npm dist-tag add ${NAME}@${VERSION} ${TAG}`,
    'read abbreviated', 'read full',
    'read full',
    'read full',
    `npm dist-tag rm ${NAME} ${TAG}`,
  ], 'a packument that showed the tag is not read again, and the tag goes once both did');
  const summary = moveSummary(result);
  assert.match(summary, /\| @scope\/launcher \| 0\.4\.9 \| probe-77-1 \| 2026-12-03T03:00:01\.500Z \| 2026-12-03T03:00:01\.500Z \(0:00\) \| 2026-12-03T03:00:05\.500Z \(0:04\) \| removed \|/);
});

test('npm refusing the add is the result: nothing is read or removed, and the summary says the trusted publisher does not allow it', async () => {
  const w = world({ add: { code: 1, output: FORBIDDEN } });
  const result = await tagMove({ name: NAME, version: VERSION, tag: TAG, ...w });
  assert.equal(result.added, 'forbidden');
  assert.deepEqual(w.events, [`npm dist-tag add ${NAME}@${VERSION} ${TAG}`]);
  assert.equal(result.removed, null);
  assert.match(result.said, /403 Forbidden/);
  const summary = moveSummary(result);
  assert.match(summary, /npm refused it \(E403\): the package's trusted publisher does not allow `npm dist-tag`\. Nothing was measured, and no tag moved\./);
});

test('an add that failed without a refusal may still have landed: the tag is removed anyway, and the summary says how that went', async () => {
  const w = world({ add: { code: 1, output: 'npm error code ETIMEDOUT' } });
  const result = await tagMove({ name: NAME, version: VERSION, tag: TAG, ...w });
  assert.equal(result.added, 'failed');
  assert.deepEqual(w.events, [`npm dist-tag add ${NAME}@${VERSION} ${TAG}`, `npm dist-tag rm ${NAME} ${TAG}`], 'nothing read, the tag removed');
  assert.equal(result.removed, 'removed');
  assert.match(moveSummary(result), /npm refused it \(failed\)\. Nothing was measured\. The add may have gone through before it failed, so the probe tag was removed\./);
  const stuck = await tagMove({ name: NAME, version: VERSION, tag: TAG, ...world({ add: { code: 1, output: 'npm error code ETIMEDOUT' }, rm: { code: 1, output: 'npm error code ETIMEDOUT' } }) });
  assert.match(moveSummary(stuck), /`npm dist-tag rm @scope\/launcher probe-77-1` failed too \(failed\) \(the tag may never have been added\): `npm dist-tag ls @scope\/launcher` shows whether it is there/);
  const unauthorized = await tagMove({ name: NAME, version: VERSION, tag: TAG, ...world({ add: { code: 1, output: 'npm error code E401' } }) });
  assert.equal(unauthorized.removed, null, 'a 401 moved nothing, so nothing is removed');
});

test('each packument is timed when its own read comes back: a slow full read never makes a fast abbreviated one look slow', async () => {
  const w = world({ reads: { abbreviated: 1, full: 1 } });
  const fetchImpl = async (url, options) => {
    if (options.headers.accept === FULL) { await new Promise(done => setTimeout(done, 50)); w.wait(9_000); }
    return w.fetchImpl(url, options);
  };
  const result = await tagMove({ name: NAME, version: VERSION, tag: TAG, ...w, fetchImpl });
  assert.equal(result.lagAbbreviatedMs, 0, 'the abbreviated read came back at once');
  assert.equal(result.lagFullMs, 9_000, 'the full read took 9 s to come back');
});

test('a packument that never shows the move within the limit is a row that says so, and the tag is still removed', async () => {
  const w = world({ reads: { abbreviated: 2, full: Infinity } });
  const result = await tagMove({ name: NAME, version: VERSION, tag: TAG, ...w, limitMs: 10_000 });
  assert.equal(result.lagAbbreviatedMs, 2_000);
  assert.equal(result.fullShown, null);
  assert.equal(result.lagFullMs, null);
  assert.equal(w.events.filter(event => event === 'read full').length, 6, 'read at 0, 2, 4, 6, 8 and 10 s, then given up');
  assert.equal(w.events.at(-1), `npm dist-tag rm ${NAME} ${TAG}`);
  assert.match(moveSummary(result), /\| not within 10 min \| removed \|/);
});

test('a probe tag the rm could not remove is named, with who can remove it', async () => {
  const w = world({ rm: { code: 1, output: 'npm error code E403' } });
  const result = await tagMove({ name: NAME, version: VERSION, tag: TAG, ...w });
  assert.equal(result.removed, 'forbidden');
  assert.match(moveSummary(result), /`npm dist-tag rm @scope\/launcher probe-77-1` failed \(forbidden\): the probe tag is still there, and an npm owner can remove it\./);
});

test('main measures the package named from the release plan into .release/tag-move.json; one it cannot measure says why', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tag-move-'));
  try {
    mkdirSync(join(root, '.release'));
    writeFileSync(join(root, '.release/release-plan.json'), JSON.stringify({ packages: [{ name: NAME, version: VERSION, directory: 'agentrun' }] }));
    const w = world();
    const env = { GITHUB_RUN_ID: '77', GITHUB_RUN_ATTEMPT: '1' };
    const { measured, summary } = await main(['node', 'release-tag-move.mjs', '--package', 'agentrun'], { root, env, ...w });
    assert.equal(measured, true);
    assert.match(summary, /How long npm took to show a dist-tag move/);
    const kept = JSON.parse(readFileSync(join(root, '.release/tag-move.json'), 'utf8'));
    assert.equal(kept.tag, TAG);
    assert.equal(kept.lagFullMs, 4_000);
    const absent = await main(['node', 'release-tag-move.mjs', '--package', 'serve'], { root, env, ...world() });
    assert.deepEqual(absent, { measured: false, summary: 'npm\'s dist-tag move was not measured (no package serve in the release plan).\n' });
    const unnamed = await main(['node', 'release-tag-move.mjs'], { root, env, ...world() });
    assert.equal(unnamed.measured, false);
    assert.match(unnamed.summary, /--package <directory> is required/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('run as a script with nothing to measure, it prints why and exits 1, for the workflow to warn and go on', () => {
  const root = mkdtempSync(join(tmpdir(), 'tag-move-cli-'));
  try {
    const script = fileURLToPath(new URL('./release-tag-move.mjs', import.meta.url));
    const run = spawnSync(process.execPath, [script, '--package', 'agentrun'], { cwd: root, encoding: 'utf8' });
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stdout, /^npm's dist-tag move was not measured \(ENOENT/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
