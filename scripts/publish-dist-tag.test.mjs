// The dist-tag the publish step publishes a package under: npm's dist-tags read from a stub fetch or a local server, never
// from the network, so a re-run of an older release's publish never moves `latest` (or `next`) back.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DIST_TAGS_ATTEMPTS, DIST_TAGS_RETRY_MS, READ_BACK_EVERY_MS, READ_BACK_MS, SUPERSEDED, distTagVerdict, main, readDistTags } from './publish-dist-tag.mjs';

const exec = promisify(execFile);
const root = new URL('..', import.meta.url);
const NAME = '@scope/launcher';
const VERSION = '0.4.38';
const noWait = async () => {};
const answer = (status, body) => async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
// npm's dist-tags with `tag` at `version` (none when undefined), beside a tag this package never asks about.
const tags = (version, tag = 'latest') => answer(200, { ...(version === undefined ? {} : { [tag]: version }), canary: '0.4.99-canary.1.gabcdef0' });

// One package directory, `launcher`, under a scratch root, as main reads packages/<directory>/package.json.
async function scratch(run, manifest = { name: NAME, version: VERSION }) {
  const dir = await mkdtemp(join(tmpdir(), 'agentrun-dist-tag-'));
  try {
    await mkdir(join(dir, 'packages', 'launcher'), { recursive: true });
    await writeFile(join(dir, 'packages', 'launcher', 'package.json'), JSON.stringify(manifest));
    return await run(dir);
  } finally { await rm(dir, { recursive: true, force: true }); }
}
const pick = (root, fetchImpl, { wait = noWait, registry, tag = 'latest' } = {}) => main(['node', 'publish-dist-tag.mjs', '--package', 'launcher', '--tag', tag], { root, fetchImpl, wait, registry });

for (const tag of ['latest', 'next']) {
  test(`no ${tag} on npm: the package is published as ${tag}`, () => scratch(async dir => {
    const other = tag === 'latest' ? 'next' : 'latest';
    for (const fetchImpl of [tags(undefined), answer(404, { error: 'Not found' }), answer(200, { beta: '0.4.1' }), tags('0.5.0', other)]) {
      const { code, tag: picked, line } = await pick(dir, fetchImpl, { tag });
      assert.equal(code, 0, line);
      assert.equal(picked, tag);
      assert.equal(line, `npm has no ${tag} @scope/launcher; 0.4.38 is published as ${tag}.`);
    }
  }));

  test(`${tag} older than the version, in semver order with prereleases: published as ${tag}`, () => scratch(async dir => {
    for (const current of ['0.4.37', '0.4.9', '0.4.38-beta.1', '0.3.99', '0.0.1']) {
      const { code, tag: picked, line } = await pick(dir, tags(current, tag), { tag });
      assert.equal(code, 0, current);
      assert.equal(picked, tag, current);
      assert.equal(line, `npm's ${tag} @scope/launcher is ${current}, older than 0.4.38; 0.4.38 is published as ${tag}.`);
    }
  }));

  test(`${tag} at the same version: ${tag}, which does not move`, () => scratch(async dir => {
    const { code, tag: picked, line } = await pick(dir, tags(VERSION, tag), { tag });
    assert.equal(code, 0);
    assert.equal(picked, tag);
    assert.equal(line, `npm's ${tag} @scope/launcher is 0.4.38, the version being published; ${tag} does not move.`);
  }));

  test(`${tag} newer than the version: superseded, and one line naming both versions`, () => scratch(async dir => {
    for (const current of ['0.4.39', '0.4.100', '0.5.0', '1.0.0', '0.4.39-beta.1']) {
      const { code, tag: picked, line } = await pick(dir, tags(current, tag), { tag });
      assert.equal(code, 0, current);
      assert.equal(picked, SUPERSEDED, current);
      assert.equal(SUPERSEDED, 'superseded');
      assert.equal(line, `npm's ${tag} @scope/launcher is ${current}, newer than 0.4.38; 0.4.38 is published under the superseded tag so ${tag} stays on ${current}.`);
    }
  }));
}

test('only the asked tag counts: a newer latest does not supersede a next, nor a newer next a latest', () => scratch(async dir => {
  assert.equal((await pick(dir, answer(200, { latest: '0.5.0', next: '0.4.37' }), { tag: 'next' })).tag, 'next');
  assert.equal((await pick(dir, answer(200, { latest: '0.4.37', next: '0.5.0' }), { tag: 'latest' })).tag, 'latest');
  assert.equal((await pick(dir, answer(200, { latest: '0.4.37', next: '0.5.0' }), { tag: 'next' })).tag, SUPERSEDED);
  const ignored = await pick(dir, answer(200, { latest: '0.4.37', next: 'oops' }), { tag: 'latest' });
  assert.equal(ignored.tag, 'latest', 'another tag that is not a version is not read');
}));

test('the verdict compares in semver order, never as text', () => {
  for (const tag of ['latest', 'next']) {
    assert.equal(distTagVerdict({ name: NAME, version: '0.4.10', tag, current: '0.4.9' }).tag, tag);
    assert.equal(distTagVerdict({ name: NAME, version: '0.4.9', tag, current: '0.4.10' }).tag, SUPERSEDED);
    assert.equal(distTagVerdict({ name: NAME, version: '0.1.0', tag, current: '0.1.0-beta.99' }).tag, tag);
    assert.equal(distTagVerdict({ name: NAME, version: '0.1.0-beta.99', tag, current: '0.1.0' }).tag, SUPERSEDED);
    assert.equal(distTagVerdict({ name: NAME, version: '0.1.0-beta.10', tag, current: '0.1.0-beta.9' }).tag, tag);
    assert.equal(distTagVerdict({ name: NAME, version: '0.4.38', tag, current: null }).tag, tag);
  }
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
    for (const asked of ['latest', 'next']) {
      let calls = 0;
      const waits = [];
      const { code, tag, line } = await pick(dir, async (...args) => { calls += 1; return fetchImpl(...args); }, { tag: asked, wait: async ms => { waits.push(ms); } });
      assert.equal(code, 1, line);
      assert.equal(tag, undefined, 'never a guess');
      assert.match(line, reason);
      assert.ok(new RegExp(`^npm's dist-tags for @scope/launcher could not be read \\(.+, after 4 tries\\), so 0\\.4\\.38 was not published: without them it can't tell whether ${asked} is newer\\.$`).test(line), line);
      assert.equal(calls, DIST_TAGS_ATTEMPTS);
      assert.deepEqual(waits, DIST_TAGS_RETRY_MS.slice(0, DIST_TAGS_ATTEMPTS - 1));
    }
  }
  assert.ok(DIST_TAGS_ATTEMPTS >= 2 && DIST_TAGS_ATTEMPTS <= 5 && DIST_TAGS_RETRY_MS.slice(0, DIST_TAGS_ATTEMPTS - 1).reduce((a, b) => a + b, 0) <= 60_000, 'a few tries, at most a minute of waiting');
}));

test('dist-tags that are not what npm answers fail it too: not JSON, not an object, the asked tag naming something that is not a version', () => scratch(async dir => {
  for (const [fetchImpl, reason, tag = 'latest'] of [
    [answer(200, '<html>'), /not JSON|Unexpected token/],
    [answer(200, ['0.4.39']), /not an object/],
    [answer(200, 'null'), /not an object/],
    [answer(200, { latest: 'next' }), /latest is "next", not a version/],
    [answer(200, { latest: 39 }), /latest is 39, not a version/],
    [answer(200, { latest: '0.4.37', next: 'soon' }), /next is "soon", not a version/, 'next'],
  ]) {
    const { code, tag: picked, line } = await pick(dir, fetchImpl, { tag });
    assert.equal(code, 1, line);
    assert.equal(picked, undefined);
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
  const { code, tag, line } = await main(['node', 'x', '--package', 'no-such-package', '--tag', 'latest'], { root: new URL('.', import.meta.url).pathname, fetchImpl: async () => assert.fail('no request') });
  assert.equal(code, 1);
  assert.equal(tag, undefined);
  assert.match(line, /^no-such-package was not published: its manifest could not be read/);
});

test('the flags may come in either order', () => scratch(async dir => {
  const { code, tag } = await main(['node', 'x', '--tag', 'next', '--package', 'launcher'], { root: dir, fetchImpl: tags('0.5.0', 'next'), wait: noWait });
  assert.equal(code, 0);
  assert.equal(tag, SUPERSEDED);
}));

const command = args => exec(process.execPath, ['scripts/publish-dist-tag.mjs', ...args], { cwd: root, env: { ...process.env, AGENTRUN_TELEMETRY: '0' } })
  .then(out => ({ status: 0, ...out }), error => ({ status: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }));

test('the command refuses bad arguments at its usage line, on stderr, with nothing on stdout', async () => {
  for (const args of [[], ['--package'], ['--package', 'agentrun'], ['--package', 'agentrun', '--tag'], ['--package', 'agentrun', '--tag', 'beta'], ['--package', 'agentrun', '--tag', 'superseded'],
    ['--package', 'agentrun', '--tag', 'latest', 'extra'], ['--package', 'agentrun', '--tag', 'latest', '--tag', 'next'], ['--pkg', 'agentrun', '--tag', 'latest'], ['--package', '--tag', 'latest'],
    ['--package', 'agentrun', '--tag', 'latest', '--read-back', '--read-back'], ['--read-back'], ['--package', 'agentrun', '--tag', 'latest', '--resumed'],
    ['--package', 'agentrun', '--tag', 'latest', '--read-back', '--resumed', '--resumed']]) {
    const refused = await command(args);
    assert.equal(refused.status, 2, args.join(' '));
    assert.equal(refused.stdout, '');
    assert.equal(refused.stderr.trim(), 'Usage: node scripts/publish-dist-tag.mjs --package <directory> --tag <latest|next> [--read-back [--resumed]]');
  }
});

test('the command prints nothing on stdout when it fails, so the step never reads a tag from a failure', async () => {
  const failed = await command(['--package', 'no-such-package', '--tag', 'latest']);
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, '');
  assert.match(failed.stderr, /^no-such-package was not published/);
});

test('a registry that stalls is cut off at each request\'s deadline, retried, and names no tag', async () => {
  // One server that never answers, and one that sends its headers and then never finishes the body: both are bounded by the
  // request's own deadline (timeoutMs), not by a TimeoutError a stub throws.
  const server = createServer((request, response) => {
    if (request.url.includes('half')) { response.writeHead(200, { 'content-type': 'application/json' }); response.write('{"latest":'); }
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  try {
    for (const prefix of ['silent', 'half']) {
      const waits = [];
      const started = Date.now();
      const read = await readDistTags(NAME, 'latest', { registry: `http://127.0.0.1:${port}/${prefix}/`, wait: async ms => { waits.push(ms); }, attempts: 2, timeoutMs: 200 });
      assert.equal(read.tags, undefined, `${prefix}: never a guess`);
      assert.equal(read.why, 'no answer in 0.2 s, after 2 tries', prefix);
      assert.deepEqual(waits, DIST_TAGS_RETRY_MS.slice(0, 1), `${prefix}: retried once`);
      assert.ok(Date.now() - started < 5_000, `${prefix}: each try ends at its deadline`);
    }
  } finally {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
  }
});

// After the launcher's upload: npm's latest must name it or a newer version. The workflow can't move a dist-tag, so an older one there
// fails the step with the command an npm owner runs. It polls, on a clock of its own: npm moves the tag when it lists the version.
const readBackOf = (dir, fetchImpl, extra = []) => {
  let clock = 0;
  const waits = [];
  const asked = [];
  const result = main(['node', 'publish-dist-tag.mjs', '--package', 'launcher', '--tag', 'latest', '--read-back', ...extra], {
    root: dir, fetchImpl: async (url, init) => { asked.push(String(url)); return fetchImpl(clock); }, wait: async ms => { waits.push(ms); clock += ms; }, now: () => clock });
  return result.then(out => ({ ...out, waits, asked }));
};

test('the read-back passes once npm\'s latest names the version published, or a newer one', () => scratch(async dir => {
  const at = await readBackOf(dir, () => tags(VERSION)());
  assert.deepEqual({ code: at.code, line: at.line, tag: at.tag }, { code: 0, line: `npm's latest ${NAME} is ${VERSION}, the version this release published.`, tag: undefined });
  assert.deepEqual(at.asked, ['https://registry.npmjs.org/-/package/@scope%2flauncher/dist-tags']);
  assert.deepEqual(at.waits, []);
  const newer = await readBackOf(dir, () => tags('0.4.39')());
  assert.deepEqual([newer.code, newer.line], [0, `npm's latest ${NAME} is 0.4.39, newer than ${VERSION}.`]);
  const later = await readBackOf(dir, clock => (clock < 20_000 ? tags('0.4.37')() : tags(VERSION)()));
  assert.equal(later.code, 0);
  assert.deepEqual(later.waits, Array(4).fill(READ_BACK_EVERY_MS), 'every 5 seconds until npm moves it');
  assert.equal(READ_BACK_EVERY_MS, 5_000);
}));

test('an older latest after the budget fails the read-back with the exact dist-tag command, and moves nothing', () => scratch(async dir => {
  const older = await readBackOf(dir, () => tags('0.4.37')());
  assert.equal(older.code, 1);
  assert.equal(older.line, `npm's latest ${NAME} is 0.4.37 5 minutes after ${VERSION} went out as latest, so an older version may hold latest. This workflow can't move it (a trusted publisher can only publish); an npm owner runs: npm dist-tag add ${NAME}@${VERSION} latest`);
  assert.equal(READ_BACK_MS, 5 * 60_000);
  assert.equal(older.waits.reduce((sum, ms) => sum + ms, 0), READ_BACK_MS, 'it polls until the budget, no longer');
  assert.equal(older.asked.length, READ_BACK_MS / READ_BACK_EVERY_MS + 1);
  const unset = await readBackOf(dir, () => tags(undefined)());
  assert.match(unset.line, /^npm's latest @scope\/launcher is unset 5 minutes after/);
  const unreadable = await readBackOf(dir, () => answer(503, 'down')());
  assert.equal(unreadable.code, 1);
  assert.match(unreadable.line, /^npm's latest @scope\/launcher could not be read \(.*503.*\) 5 minutes after 0\.4\.38 went out as latest.*npm dist-tag add @scope\/launcher@0\.4\.38 latest$/);
}));

// A re-run that finds the launcher on npm already can't know the tag its earlier try used: next or superseded naming exactly this
// version says that try put it there; otherwise it went out as latest, and latest is read back as after an upload.
test('a resumed read-back passes when next or superseded names exactly this version, and otherwise reads latest back as an upload does', () => scratch(async dir => {
  for (const other of ['next', 'superseded']) {
    const under = await readBackOf(dir, () => answer(200, { latest: '0.4.37', [other]: VERSION })(), ['--resumed']);
    assert.deepEqual([under.code, under.line, under.waits], [0, `npm's ${other} ${NAME} is ${VERSION}: an earlier try of this release published it under ${other}, not latest.`, []], other);
    const notResumed = await readBackOf(dir, () => answer(200, { latest: '0.4.37', [other]: VERSION })());
    assert.equal(notResumed.code, 1, `${other}: only a resumed read-back takes the other tags`);
  }
  const newerNext = await readBackOf(dir, () => answer(200, { latest: '0.4.37', next: '0.4.39' })(), ['--resumed']);
  assert.equal(newerNext.code, 1, 'another tag at another version says nothing about this one');
  assert.match(newerNext.line, /^npm's latest @scope\/launcher is 0\.4\.37 5 minutes after 0\.4\.38 went out as latest.*npm dist-tag add @scope\/launcher@0\.4\.38 latest$/);
  const held = await readBackOf(dir, () => tags('0.4.37')(), ['--resumed']);
  assert.equal(held.code, 1, 'a failed read-back fails again on the re-run');
  assert.deepEqual([(await readBackOf(dir, () => tags(VERSION)(), ['--resumed'])).code, (await readBackOf(dir, () => tags('0.4.39')(), ['--resumed'])).code], [0, 0]);
}));
