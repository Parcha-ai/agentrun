// How the pinned CLI renews a person's login, seen from outside it. A host that renews a login in the CLI's place
// (serve's claude-login-token.ts) sends the CLI's own request, takes its locks and writes the file back as it does; the
// adapter states that once (src/login-refresh.ts, exported as CLAUDE_LOGIN_REFRESH and from /facts as loginRefresh).
// Each fact is checked here on the installed CLI, so a repin that changes one fails this file and not a host's renewal
// at a person's login.
//
// The CLI runs `-p` on a scratch login of fake values. Its HTTPS goes through a proxy on loopback to a stand-in for the
// two hosts it calls, whose certificate this file makes: nothing leaves the machine. Linux only: there the CLI keeps its
// login in a file (on macOS, in the keychain).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, rmdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { CLAUDE_LOGIN_REFRESH, claudeAgentExecutable } from '@parcha/agentrun-harness-claude';
import { loginRefresh } from '@parcha/agentrun-harness-claude/facts';

const { tokenUrl, clientId, scopes, lockName, legacyLockSuffix, lockStaleMs, lockUpdateMs } = CLAUDE_LOGIN_REFRESH;
const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/credentials-cli-2.1.355.json', import.meta.url), 'utf8')).claudeAiOauth;
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-claude-renewal-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));

const [KEY, CERT] = ['key.pem', 'cert.pem'].map((name) => join(ROOT, name));
const required = process.env.AGENTRUN_CLAUDE_AGENT_REQUIRE_BINARY === '1';
const missing = process.platform !== 'linux' ? 'the CLI keeps its login in a file on Linux only'
  : !claudeAgentExecutable() ? 'no pinned CLI installed here'
    : spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', KEY, '-out', CERT, '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:platform.claude.com,DNS:api.anthropic.com'], { stdio: 'ignore' }).status !== 0 ? 'openssl made no certificate' : undefined;
const skip = missing && !(required && process.platform === 'linux') ? missing : false;
const MINUTE = 60_000;
/** The scopes an answer grants. The CLI takes a token granted none for no login of its own, and asks once more. */
const GRANTED = 'user:inference user:profile';

/** Made-up logins, told apart by name: the one the run starts with, what a renewal answers, another program's, a token alone. */
const OLD = { access: 'old-access', refresh: 'old-refresh' };
const RENEWED = { access: 'renewed-access', refresh: 'renewed-refresh' };
const THEIRS = { access: 'their-access', refresh: 'their-refresh' };
const ALONE = 'token-alone';

/** One `-p` run of the pinned CLI. `login` is what its credentials file holds (none without it) and `env` is added to its
 *  own; `during({dir})` runs beside it. `answer({dir, body})` gives the token endpoint's answer. Returned: each renewal
 *  asked for, the bearer of each model request, and the credentials file as the CLI left it. */
async function run(t, { login, env = {}, during, answer = () => ({ access_token: RENEWED.access, refresh_token: RENEWED.refresh, expires_in: 28_800, scope: GRANTED }) }) {
  const root = mkdtempSync(join(ROOT, 'run-'));
  const dir = join(root, 'config');
  for (const name of ['home', 'config', 'cwd']) mkdirSync(join(root, name));
  const file = join(dir, '.credentials.json');
  if (login) writeFileSync(file, JSON.stringify({ claudeAiOauth: login }), { mode: 0o600 });
  const renewals = [];
  const bearers = [];
  const json = (res, status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  const api = createTlsServer({ key: readFileSync(KEY), cert: readFileSync(CERT) }, async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const url = `https://${req.headers.host}${req.url}`;
    if (url === tokenUrl) {
      const asked = { method: req.method, type: req.headers['content-type'], body: JSON.parse(body) };
      renewals.push(asked);
      return json(res, 200, await answer({ dir, asked }));
    }
    if (!req.url.startsWith('/v1/messages')) return json(res, 404, {});
    bearers.push(req.headers.authorization);
    return json(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'the test ends here' } });
  });
  const proxy = createServer((_req, res) => res.writeHead(502).end());
  proxy.on('connect', (_req, socket, head) => {
    const upstream = connect(api.address().port, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 OK\r\n\r\n');
      upstream.write(head);
      upstream.pipe(socket).pipe(upstream);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });
  for (const server of [api, proxy]) await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const via = `http://127.0.0.1:${proxy.address().port}`;
  const cli = spawn(claudeAgentExecutable(), ['-p', 'hi', '--model', 'claude-sonnet-5-5'], { cwd: join(root, 'cwd'), stdio: 'ignore', env: {
    PATH: '/usr/bin:/bin', HOME: join(root, 'home'), CLAUDE_CONFIG_DIR: dir, HTTPS_PROXY: via, HTTP_PROXY: via, NODE_EXTRA_CA_CERTS: CERT,
    DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ...env,
  } });
  const ended = new Promise((resolve) => cli.once('close', resolve));
  t.after(async () => {
    cli.kill('SIGKILL');
    await ended;
    for (const server of [api, proxy]) { server.closeAllConnections(); server.close(); }
  });
  await Promise.all([ended, during?.({ dir, file, renewals, bearers })]);
  return { dir, renewals, bearers, after: existsSync(file) ? { mode: statSync(file).mode & 0o777, login: JSON.parse(readFileSync(file, 'utf8')).claudeAiOauth } : undefined };
}

/** A login that ends in `minutes`, in the fields the CLI writes. */
const login = (minutes, extra = {}) => ({ ...FIXTURE, accessToken: OLD.access, refreshToken: OLD.refresh, expiresAt: Date.now() + minutes * MINUTE, refreshTokenExpiresAt: Date.now() + 10_000 * MINUTE, ...extra });
/** Both locks a renewal holds, on the config dir `dir`. */
const locks = (dir) => [join(dir, lockName), `${dir}${legacyLockSuffix}`];

test('the login renewal is stated once: the same frozen facts from the adapter and from /facts', () => {
  assert.equal(loginRefresh, CLAUDE_LOGIN_REFRESH, 'a host reads them without loading the SDK');
  assert.ok(Object.isFrozen(CLAUDE_LOGIN_REFRESH) && Object.isFrozen(scopes));
});

describe('the pinned CLI on a login of its own', { skip, concurrency: true, timeout: 100_000 }, () => {
  test('4 minutes from its end it is renewed: the stated request under both locks, each touched while held, then written back whole at 0600', async (t) => {
    const before = login(4);
    const held = [];
    const ran = await run(t, { login: before, answer: async ({ dir }) => {
      const touched = () => locks(dir).map((path) => { const at = statSync(path); return at.isDirectory() && at.mtimeMs; });
      held.push(touched());
      await sleep(lockUpdateMs + 2_500);
      held.push(touched());
      return { access_token: RENEWED.access, refresh_token: RENEWED.refresh, expires_in: 28_800, scope: GRANTED };
    } });
    assert.equal(ran.renewals.length, 1);
    assert.equal(ran.renewals[0].method, 'POST');
    assert.match(ran.renewals[0].type, /^application\/json/);
    assert.deepEqual(ran.renewals[0].body, { grant_type: 'refresh_token', refresh_token: OLD.refresh, client_id: FIXTURE.clientId, scope: FIXTURE.scopes.join(' ') }, "the login's own client and scopes");
    for (const i of [0, 1]) assert.ok(held[0][i] && held[1][i] > held[0][i], `${locks('<config dir>')[i]} is a directory, touched within ${lockUpdateMs} ms: ${JSON.stringify(held)}`);
    assert.deepEqual(locks(ran.dir).filter(existsSync), [], 'both locks are let go');
    assert.equal(ran.after.mode, 0o600);
    assert.deepEqual(Object.keys(ran.after.login), Object.keys(FIXTURE), 'the fields the fixture holds, in order');
    const { expiresAt, ...rest } = ran.after.login;
    const { expiresAt: _old, ...kept } = before;
    assert.deepEqual(rest, { ...kept, accessToken: RENEWED.access, refreshToken: RENEWED.refresh }, 'what the answer does not give is kept');
    assert.ok(Math.abs(expiresAt - Date.now() - 28_800_000) < MINUTE, `it ends expires_in seconds from now: ${expiresAt}`);
    assert.deepEqual([...new Set(ran.bearers)], [`Bearer ${RENEWED.access}`], 'the model request carries the new token');
  });

  test('a login that names no client is renewed as the CLI\'s own client, with its default scopes', async (t) => {
    const { clientId: _own, ...unnamed } = login(4);
    const ran = await run(t, { login: unnamed });
    assert.deepEqual(ran.renewals.map((r) => r.body), [{ grant_type: 'refresh_token', refresh_token: OLD.refresh, client_id: clientId, scope: scopes.join(' ') }]);
  });

  test('an answer with no refresh token keeps the one sent, and one that ends the refresh token moves its end', async (t) => {
    const ran = await run(t, { login: login(4), answer: () => ({ access_token: RENEWED.access, expires_in: 28_800, scope: GRANTED, refresh_token_expires_in: 3_600 }) });
    assert.equal(ran.after.login.refreshToken, OLD.refresh);
    assert.ok(Math.abs(ran.after.login.refreshTokenExpiresAt - Date.now() - 3_600_000) < MINUTE, String(ran.after.login.refreshTokenExpiresAt));
  });

  test('6 minutes from its end it is used as it is: the margin is 5 minutes', async (t) => {
    const before = login(6);
    const ran = await run(t, { login: before });
    assert.deepEqual(ran.renewals, []);
    assert.deepEqual(ran.after.login, before);
    assert.deepEqual([...new Set(ran.bearers)], [`Bearer ${OLD.access}`]);
  });

  test('while another holder has the lock it waits, and takes the token that holder wrote instead of renewing', async (t) => {
    const ran = await run(t, { login: login(4), during: async ({ dir, file, renewals, bearers }) => {
      // Old, and still younger than a dead holder's.
      const [lock] = locks(dir);
      mkdirSync(lock);
      const made = (Date.now() - lockStaleMs + 20_000) / 1000;
      utimesSync(lock, made, made);
      await sleep(5_000);
      assert.deepEqual([renewals.length, bearers.length], [0, 0], 'nothing is asked while the lock is held');
      writeFileSync(file, JSON.stringify({ claudeAiOauth: login(480, { accessToken: THEIRS.access, refreshToken: THEIRS.refresh }) }), { mode: 0o600 });
      rmdirSync(lock);
    } });
    assert.deepEqual(ran.renewals, []);
    assert.deepEqual([...new Set(ran.bearers)], [`Bearer ${THEIRS.access}`]);
  });

  test('a lock past its age is a dead holder\'s: taken over, and the login renewed', async (t) => {
    const ran = await run(t, { login: login(4), during: async ({ dir }) => {
      const made = (Date.now() - lockStaleMs - 5_000) / 1000;
      for (const lock of locks(dir)) { mkdirSync(lock); utimesSync(lock, made, made); }
    } });
    assert.equal(ran.renewals.length, 1);
    assert.equal(ran.after.login.accessToken, RENEWED.access);
  });

  // What a run under a user of its own is given (login.ts ClaudeLoginToken): no refresh token, so nothing to renew.
  test('a token alone (CLAUDE_CODE_OAUTH_TOKEN) is used as it is: no renewal, and no login file', async (t) => {
    const ran = await run(t, { env: { CLAUDE_CODE_OAUTH_TOKEN: ALONE } });
    assert.deepEqual(ran.renewals, []);
    assert.deepEqual([...new Set(ran.bearers)], [`Bearer ${ALONE}`]);
    assert.equal(ran.after, undefined, `no credentials file: ${readdirSync(ran.dir)}`);
  });
});
