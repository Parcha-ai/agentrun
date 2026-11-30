// The hold on a package whose manifest names the oldest hosted serve it needs: hosted's version read from a fake capabilities
// answer (a stub fetch, or a local server for the command), never from the network.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { readFileSync } from 'node:fs';
import { HOSTED_ATTEMPTS, HOSTED_RETRY_MS, holdVerdict, hostedServeFloor, main, readHostedServeVersion } from './hosted-serve-floor.mjs';
import { compareVersions } from './release-version.mjs';

const exec = promisify(execFile);
const root = new URL('..', import.meta.url);
const launcher = JSON.parse(readFileSync(new URL('packages/agentrun/package.json', root), 'utf8'));
const serve = JSON.parse(readFileSync(new URL('packages/serve/package.json', root), 'utf8'));
const URL_ = 'http://hosted.test/v2/capabilities';
const answer = (status, body) => async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const capabilities = version => answer(200, { contract: 'agentrun.v2/0', server: { name: '@parcha/agentrun-serve', version, platform: 'linux' } });
const noWait = async () => {};

test('semver order with prereleases: beta.67 < beta.68 < beta.69 < beta.100, and 0.1.0 is above every 0.1.0 prerelease', () => {
  const ordered = ['0.1.0-beta.9', '0.1.0-beta.67', '0.1.0-beta.68', '0.1.0-beta.69', '0.1.0-beta.100', '0.1.0', '0.1.1-beta.1', '0.2.0'];
  for (let i = 0; i < ordered.length; i += 1) {
    for (let j = 0; j < ordered.length; j += 1) assert.equal(compareVersions(ordered[i], ordered[j]), Math.sign(i - j), `${ordered[i]} vs ${ordered[j]}`);
  }
  assert.equal(compareVersions('0.1.0', '0.1.0-beta.99'), 1);
});

test('the floor is a manifest\'s agentrun.hostedServeFloor: a version, or null when the manifest names none', () => {
  assert.equal(hostedServeFloor({ agentrun: { hostedServeFloor: '0.1.0-beta.68' } }), '0.1.0-beta.68');
  assert.equal(hostedServeFloor({ name: 'x' }), null);
  assert.equal(hostedServeFloor({ agentrun: { hostedRoutes: [] } }), null);
  for (const bad of ['beta.68', 'v0.1.0-beta.68', '', 68, null]) assert.throws(() => hostedServeFloor({ agentrun: { hostedServeFloor: bad } }), /hostedServeFloor/, String(bad));
});

test('the launcher requires its hosted source routes without a floor newer than the serve it pins', () => {
  const floor = hostedServeFloor(launcher);
  assert.ok(compareVersions(floor, '0.1.0-beta.74') >= 0, 'the floor includes the hosted source setup routes');
  assert.ok(compareVersions(floor, serve.version) <= 0, `the floor ${floor} is above the serve on main, ${serve.version}`);
  assert.ok(compareVersions(floor, launcher.dependencies['@parcha/agentrun-serve']) <= 0, 'the floor is no newer than the serve the launcher installs');
});

test('hosted\'s serve version is the capabilities answer\'s server.version, read with no token in one request when it answers', async () => {
  const asked = [];
  const read = await readHostedServeVersion(URL_, { wait: async () => assert.fail('no retry'), fetchImpl: async (url, init) => { asked.push([String(url), init?.headers?.authorization]); return capabilities('0.1.0-beta.69')(); } });
  assert.deepEqual(read, { version: '0.1.0-beta.69' });
  assert.deepEqual(asked, [[URL_, undefined]]);
});

test('an unreadable answer is retried a bounded number of times, with bounded waits, then gives the reason', async () => {
  for (const [fetchImpl, reason] of [
    [answer(503, 'down'), /HTTP 503/],
    [answer(404, { error: 'not_found' }), /HTTP 404/],
    [answer(200, { contract: 'agentrun.v2/0' }), /no server\.version/],
    [answer(200, { server: { version: 'latest' } }), /server\.version "latest" is not a version/],
    [answer(200, '<html>'), /not JSON/],
    [async () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }); }, /ECONNREFUSED/],
    [async () => { throw new DOMException('timed out', 'TimeoutError'); }, /no answer in 10 s/],
  ]) {
    let calls = 0;
    const waits = [];
    const read = await readHostedServeVersion(URL_, { wait: async ms => { waits.push(ms); }, fetchImpl: async (...args) => { calls += 1; return fetchImpl(...args); } });
    assert.equal(read.version, undefined);
    assert.match(read.why, reason);
    assert.match(read.why, new RegExp(`after ${HOSTED_ATTEMPTS} tries`));
    assert.equal(calls, HOSTED_ATTEMPTS);
    assert.deepEqual(waits, HOSTED_RETRY_MS.slice(0, HOSTED_ATTEMPTS - 1));
  }
  assert.ok(HOSTED_ATTEMPTS >= 2 && HOSTED_ATTEMPTS <= 5 && HOSTED_RETRY_MS.reduce((a, b) => a + b, 0) <= 30_000, 'a few tries, under half a minute of waiting');
});

test('a transient failure followed by an answer reads the answer', async () => {
  let calls = 0;
  const read = await readHostedServeVersion(URL_, { wait: noWait, fetchImpl: async () => (calls += 1) < 3 ? answer(502, '')() : capabilities('0.1.0-beta.68')() });
  assert.deepEqual(read, { version: '0.1.0-beta.68' });
  assert.equal(calls, 3);
});

test('each request is bounded by a timeout signal', async () => {
  let signal;
  await readHostedServeVersion(URL_, { wait: noWait, fetchImpl: async (url, init) => { signal = init.signal; return capabilities('0.1.0-beta.68')(); } });
  assert.ok(signal instanceof AbortSignal, 'the request carries a signal');
});

test('the verdict: at or above the floor publishes as latest; below it, or unreadable, holds it off latest with one line naming the floor, hosted\'s answer, next and the dist-tag command', () => {
  const base = { name: '@parcha/agentrun', version: '0.4.38', directory: 'agentrun', floor: '0.1.0-beta.68', url: URL_ };
  const after = 'latest stays on the previous @parcha/agentrun. Once hosted serves 0.1.0-beta.68 or newer, an npm owner runs: npm dist-tag add @parcha/agentrun@0.4.38 latest';
  for (const version of ['0.1.0-beta.68', '0.1.0-beta.69', '0.1.0', '0.2.0-beta.1']) {
    const verdict = holdVerdict({ ...base, hosted: { version } });
    assert.equal(verdict.code, 0, version);
    assert.match(verdict.line, new RegExp(`hosted serves ${version.replace(/\./g, '\\.')}`));
    assert.doesNotMatch(verdict.line, /next|dist-tag/);
  }
  for (const version of ['0.1.0-beta.67', '0.1.0-beta.9', '0.0.9']) {
    const { code, line } = holdVerdict({ ...base, hosted: { version } });
    assert.equal(code, 1, version);
    assert.ok(!line.includes('\n'), 'one line');
    assert.match(line, /^@parcha\/agentrun 0\.4\.38 is published at the next tag, not latest: /);
    assert.ok(line.includes(`hosted serves ${version} (${URL_}), older than 0.1.0-beta.68`), line);
    assert.match(line, /agentrun\.hostedServeFloor in packages\/agentrun\/package\.json/);
    assert.ok(line.endsWith(after), line);
    assert.doesNotMatch(line, /Re-run/);
  }
  const { code, line } = holdVerdict({ ...base, hosted: { why: 'HTTP 404, after 4 tries' } });
  assert.equal(code, 1);
  assert.ok(!line.includes('\n'));
  assert.match(line, /^@parcha\/agentrun 0\.4\.38 is published at the next tag, not latest: /);
  assert.ok(line.includes(`hosted's serve version could not be read from ${URL_} (HTTP 404, after 4 tries), so it can't be checked against 0.1.0-beta.68`), line);
  assert.ok(line.endsWith(after), line);
});

// The command, against a local server standing in for hosted. The real launcher manifest names the floor; dsl names none. It
// answers under a path of its own, so another process probing local ports is neither answered nor counted.
async function hosted(respond, run) {
  const asked = [];
  const prefix = `/${randomUUID()}`;
  const server = createServer((request, response) => {
    if (!request.url.startsWith(`${prefix}/`)) { response.writeHead(404, { connection: 'close' }); response.end(); return; }
    asked.push(`${request.method} ${request.url.slice(prefix.length)} ${request.headers.authorization ?? ''}`.trim());
    respond(response);
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  try { return await run(`http://127.0.0.1:${server.address().port}${prefix}/v2/capabilities`, asked); } finally { await new Promise(done => server.close(done)); }
}
const json = (status, body) => response => { response.writeHead(status, { 'content-type': 'application/json', connection: 'close' }); response.end(JSON.stringify(body)); };
const command = (args) => exec(process.execPath, ['scripts/hosted-serve-floor.mjs', ...args], { cwd: root, env: { ...process.env, AGENTRUN_TELEMETRY: '0' } })
  .then(out => ({ status: 0, ...out }), error => ({ status: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }));

test('the command holds the launcher below its floor and passes it at the floor, printing one line on stdout', () => hosted(json(200, { server: { version: '0.1.0-beta.67' } }), async (url, asked) => {
  const held = await command(['--package', 'agentrun', '--hosted', url]);
  assert.equal(held.status, 1, held.stderr);
  assert.equal(held.stdout.trim().split('\n').length, 1);
  assert.match(held.stdout, new RegExp(`^@parcha/agentrun ${launcher.version.replace(/\./g, '\\.')} is published at the next tag, not latest: hosted serves 0\\.1\\.0-beta\\.67`));
  assert.ok(held.stdout.trim().endsWith(`npm dist-tag add @parcha/agentrun@${launcher.version} latest`), held.stdout);
  assert.deepEqual(asked, ['GET /v2/capabilities'], 'one request, with no token');
}));

test('the command passes the launcher at its floor', () => hosted(json(200, { server: { version: hostedServeFloor(launcher) } }), async url => {
  const passed = await command(['--package', 'agentrun', '--hosted', url]);
  assert.equal(passed.status, 0, passed.stderr);
  assert.ok(passed.stdout.includes(`hosted serves ${hostedServeFloor(launcher)}`), passed.stdout);
}));

test('the command asks hosted nothing for a package that names no floor', () => hosted(json(500, {}), async (url, asked) => {
  const passed = await command(['--package', 'dsl', '--hosted', url]);
  assert.equal(passed.status, 0, passed.stderr);
  assert.match(passed.stdout, /@parcha\/agentrun-dsl names no hosted serve floor/);
  assert.deepEqual(asked, []);
}));

test('the command has no default URL and refuses to run without one', async () => {
  for (const args of [['--package', 'agentrun'], ['--package', 'agentrun', '--hosted'], ['--package', 'agentrun', '--hosted', 'api.agentrun.ai'], ['--hosted', 'http://x/', '--package', 'agentrun'], []]) {
    const refused = await command(args);
    assert.notEqual(refused.status, 0, args.join(' '));
    assert.match(refused.stdout, /Usage: node scripts\/hosted-serve-floor\.mjs --package <directory> --hosted <capabilities URL>/);
  }
  assert.ok(!readFileSync(new URL('scripts/hosted-serve-floor.mjs', root), 'utf8').includes('api.agentrun.ai'), 'the URL lives in the workflow, not here');
});

// Exit 1 sends the package out at next; a check that can't run at all is not that verdict, and the release stops on it, as on a
// registry answer it can't read.
test('main can\'t check a package whose manifest cannot be read: exit 2, saying why, not a hold', async () => {
  const { code, line } = await main(['node', 'x', '--package', 'no-such-package', '--hosted', URL_], { root: new URL('.', import.meta.url).pathname, fetchImpl: async () => assert.fail('no request') });
  assert.equal(code, 2);
  assert.match(line, /^no-such-package: its hosted serve floor could not be checked/);
});

test('main bounds each request by the timeout it is given', async () => {
  let calls = 0;
  const { code, line } = await main(['node', 'x', '--package', 'agentrun', '--hosted', URL_], { root: new URL('..', import.meta.url).pathname, wait: noWait, timeoutMs: 250,
    fetchImpl: async () => { calls += 1; throw new DOMException('timed out', 'TimeoutError'); } });
  assert.equal(code, 1);
  assert.equal(calls, HOSTED_ATTEMPTS);
  assert.match(line, /no answer in 0\.25 s, after 4 tries/);
});
