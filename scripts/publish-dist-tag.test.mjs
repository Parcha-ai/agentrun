// The dist-tag launcher-after-hosted publishes a held package under: npm's dist-tags read from a stub fetch, never from the
// network, so a re-run of an older release's job never moves `latest` back.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DIST_TAGS_ATTEMPTS, DIST_TAGS_RETRY_MS, SUPERSEDED, distTagVerdict, main } from './publish-dist-tag.mjs';

const exec = promisify(execFile);
const root = new URL('..', import.meta.url);
const NAME = '@scope/launcher';
const VERSION = '0.4.38';
const noWait = async () => {};
const answer = (status, body) => async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const tags = latest => answer(200, latest === undefined ? {} : { latest, canary: '0.4.99-canary.1.gabcdef0' });

// One package directory, `launcher`, under a scratch root, as main reads packages/<directory>/package.json.
async function scratch(run, manifest = { name: NAME, version: VERSION }) {
  const dir = await mkdtemp(join(tmpdir(), 'agentrun-dist-tag-'));
  try {
    await mkdir(join(dir, 'packages', 'launcher'), { recursive: true });
    await writeFile(join(dir, 'packages', 'launcher', 'package.json'), JSON.stringify(manifest));
    return await run(dir);
  } finally { await rm(dir, { recursive: true, force: true }); }
}
const pick = (root, fetchImpl, { wait = noWait, registry } = {}) => main(['node', 'publish-dist-tag.mjs', '--package', 'launcher'], { root, fetchImpl, wait, registry });

test('no latest on npm: the package is published as latest', () => scratch(async dir => {
  for (const fetchImpl of [tags(undefined), answer(404, { error: 'Not found' }), answer(200, { beta: '0.4.1' })]) {
    const { code, tag, line } = await pick(dir, fetchImpl);
    assert.equal(code, 0, line);
    assert.equal(tag, 'latest');
    assert.match(line, /npm has no latest @scope\/launcher; 0\.4\.38 is published as latest\./);
  }
}));

test('latest older than the version, in semver order with prereleases: published as latest', () => scratch(async dir => {
  for (const latest of ['0.4.37', '0.4.9', '0.4.38-beta.1', '0.3.99', '0.0.1']) {
    const { code, tag, line } = await pick(dir, tags(latest));
    assert.equal(code, 0, latest);
    assert.equal(tag, 'latest', latest);
    assert.ok(line.includes(`npm's latest @scope/launcher is ${latest}, older than 0.4.38`), line);
  }
}));

test('latest at the same version: latest, which does not move', () => scratch(async dir => {
  const { code, tag, line } = await pick(dir, tags(VERSION));
  assert.equal(code, 0);
  assert.equal(tag, 'latest');
  assert.match(line, /is 0\.4\.38, the version being published; latest does not move/);
}));

test('latest newer than the version: superseded, and one line naming both versions', () => scratch(async dir => {
  for (const latest of ['0.4.39', '0.4.100', '0.5.0', '1.0.0', '0.4.39-beta.1']) {
    const { code, tag, line } = await pick(dir, tags(latest));
    assert.equal(code, 0, latest);
    assert.equal(tag, SUPERSEDED, latest);
    assert.equal(SUPERSEDED, 'superseded');
    assert.ok(!line.includes('\n'));
    assert.equal(line, `npm's latest @scope/launcher is ${latest}, newer than 0.4.38; 0.4.38 is published under the superseded tag so latest stays on ${latest}.`);
  }
}));

test('the verdict compares in semver order, never as text', () => {
  assert.equal(distTagVerdict({ name: NAME, version: '0.4.10', latest: '0.4.9' }).tag, 'latest');
  assert.equal(distTagVerdict({ name: NAME, version: '0.4.9', latest: '0.4.10' }).tag, SUPERSEDED);
  assert.equal(distTagVerdict({ name: NAME, version: '0.1.0', latest: '0.1.0-beta.99' }).tag, 'latest');
  assert.equal(distTagVerdict({ name: NAME, version: '0.1.0-beta.99', latest: '0.1.0' }).tag, SUPERSEDED);
  assert.equal(distTagVerdict({ name: NAME, version: '0.4.38', latest: null }).tag, 'latest');
});

test('npm\'s dist-tags are read once, from the registry\'s dist-tags document for the package, with no token', () => scratch(async dir => {
  const asked = [];
  const { tag } = await pick(dir, async (url, init) => { asked.push([String(url), init?.headers?.authorization]); return tags('0.4.37')(); }, { wait: async () => assert.fail('no retry') });
  assert.equal(tag, 'latest');
  assert.deepEqual(asked, [['https://registry.npmjs.org/-/package/@scope%2flauncher/dist-tags', undefined]]);
  const elsewhere = [];
  await pick(dir, async url => { elsewhere.push(String(url)); return tags('0.4.37')(); }, { registry: 'http://registry.test/prefix/' });
  assert.deepEqual(elsewhere, ['http://registry.test/prefix/-/package/@scope%2flauncher/dist-tags'], 'a registry named in its place is asked instead');
}));

test('dist-tags it cannot read are retried a bounded number of times, then it fails saying why and names no tag', () => scratch(async dir => {
  for (const [fetchImpl, reason] of [
    [answer(503, 'down'), /HTTP 503, after 4 tries/],
    [answer(500, ''), /HTTP 500/],
    [answer(401, { error: 'nope' }), /HTTP 401/],
    [async () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }); }, /the request failed: ECONNREFUSED/],
    [async () => { throw new DOMException('timed out', 'TimeoutError'); }, /no answer in 10 s/],
  ]) {
    let calls = 0;
    const waits = [];
    const { code, tag, line } = await pick(dir, async (...args) => { calls += 1; return fetchImpl(...args); }, { wait: async ms => { waits.push(ms); } });
    assert.equal(code, 1, line);
    assert.equal(tag, undefined, 'never a guess');
    assert.match(line, reason);
    assert.match(line, /^npm's dist-tags for @scope\/launcher could not be read \(.+, after 4 tries\), so 0\.4\.38 was not published: without them it can't tell whether latest is newer\.$/);
    assert.equal(calls, DIST_TAGS_ATTEMPTS);
    assert.deepEqual(waits, DIST_TAGS_RETRY_MS.slice(0, DIST_TAGS_ATTEMPTS - 1));
  }
  assert.ok(DIST_TAGS_ATTEMPTS >= 2 && DIST_TAGS_ATTEMPTS <= 5 && DIST_TAGS_RETRY_MS.slice(0, DIST_TAGS_ATTEMPTS - 1).reduce((a, b) => a + b, 0) <= 60_000, 'a few tries, at most a minute of waiting');
}));

test('dist-tags that are not what npm answers fail it too: not JSON, not an object, a latest that is not a version', () => scratch(async dir => {
  for (const [fetchImpl, reason] of [
    [answer(200, '<html>'), /not JSON|Unexpected token/],
    [answer(200, ['0.4.39']), /not an object/],
    [answer(200, 'null'), /not an object/],
    [answer(200, { latest: 'next' }), /latest is "next", not a version/],
    [answer(200, { latest: 39 }), /latest is 39, not a version/],
  ]) {
    const { code, tag, line } = await pick(dir, fetchImpl);
    assert.equal(code, 1, line);
    assert.equal(tag, undefined);
    assert.match(line, reason);
    assert.match(line, /so 0\.4\.38 was not published/);
  }
}));

test('a transient failure followed by an answer reads the answer', () => scratch(async dir => {
  let calls = 0;
  const { code, tag } = await pick(dir, async () => (calls += 1) < DIST_TAGS_ATTEMPTS ? answer(502, '')() : tags('0.4.39')());
  assert.equal(code, 0);
  assert.equal(tag, SUPERSEDED);
  assert.equal(calls, DIST_TAGS_ATTEMPTS);
}));

test('a manifest it cannot read fails it without a request', async () => {
  const { code, tag, line } = await main(['node', 'x', '--package', 'no-such-package'], { root: new URL('.', import.meta.url).pathname, fetchImpl: async () => assert.fail('no request') });
  assert.equal(code, 1);
  assert.equal(tag, undefined);
  assert.match(line, /^no-such-package was not published: its manifest could not be read/);
});

const command = args => exec(process.execPath, ['scripts/publish-dist-tag.mjs', ...args], { cwd: root, env: { ...process.env, AGENTRUN_TELEMETRY: '0' } })
  .then(out => ({ status: 0, ...out }), error => ({ status: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }));

test('the command refuses bad arguments at its usage line, on stderr, with nothing on stdout', async () => {
  for (const args of [[], ['--package'], ['--package', 'agentrun', 'extra'], ['--pkg', 'agentrun']]) {
    const refused = await command(args);
    assert.equal(refused.status, 2, args.join(' '));
    assert.equal(refused.stdout, '');
    assert.match(refused.stderr, /Usage: node scripts\/publish-dist-tag\.mjs --package <directory>/);
  }
});

test('the command prints nothing on stdout when it fails, so the job never reads a tag from a failure', async () => {
  const failed = await command(['--package', 'no-such-package']);
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, '');
  assert.match(failed.stderr, /^no-such-package was not published/);
});
