// The model proxy admits the session's key only from the session's own processes (ModelProxyOptions.peers): the process
// the host started (admitProcess) and its descendants. Another process of the same user that holds the key (it can read
// the harness's environment) is refused. Each caller here is a real process of this test's user, on Linux's /proc. No
// network: the provider is a fake fetch.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as host from '@parcha/agentrun-kernel/host';
import { peerOf, pinOf } from '../dist/host/peer.js';

const { startModelProxy } = host;
const KEY = 'not-a-secret';
const linux = (() => {
  try {
    readFileSync('/proc/self/net/tcp', 'utf8');
    return true;
  } catch {
    return false;
  }
})();
const skip = linux ? false : 'reads Linux /proc';
const policy = {
  id: 'test',
  routes: [{ method: 'POST', path: '/v1/test' }],
  keyOf: (headers) => String(headers.authorization ?? '').replace(/^Bearer /, ''),
  authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
  apply: (body) => ({ ...body, model: 'session-model' }),
  usageOf: () => undefined,
};

async function proxyFor(t, extra = {}) {
  const sent = [];
  const p = await startModelProxy({
    policy, model: 'session-model', origin: 'https://provider.invalid', credential: () => 'fake', price: () => 0, log: () => {},
    hooks: { beforeRequest: async () => ({}), afterRequest: async () => {} },
    fetch: async () => {
      sent.push(1);
      return Response.json({ ok: true });
    },
    peers: true,
    ...extra,
  }, KEY);
  t.after(() => p.close());
  return { p, sent };
}

/** A caller: a node process that waits for a line on stdin, then asks the proxy with `key` and prints the status. With
 *  `depth` it starts a child of its own instead (and that one its own, ...), and the deepest asks: a harness's tool's tool. */
const CALLER = `
const { spawn } = require('node:child_process');
const [url, key, depth] = process.argv.slice(2);
process.stdin.once('data', () => {
  if (Number(depth) > 0) {
    const c = spawn(process.execPath, [__filename, url, key, String(Number(depth) - 1)], { stdio: ['pipe', 'inherit', 'inherit'] });
    c.stdin.end('go\\n');
    c.on('exit', (code) => process.exit(code ?? 1));
    return;
  }
  fetch(url + '/v1/test', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key }, body: '{}' })
    .then((res) => { process.stdout.write(String(res.status)); process.exit(0); }, (e) => { process.stderr.write(String(e)); process.exit(1); });
});
`;
const dir = mkdtempSync(join(tmpdir(), 'proxy-peer-'));
const callerFile = join(dir, 'caller.cjs');
writeFileSync(callerFile, CALLER);
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));

/** Starts a caller process and returns it, and `go`, which lets it ask and resolves to what it printed. */
function caller(url, key, depth = 0) {
  const child = spawn(process.execPath, [callerFile, url, key, String(depth)], { stdio: ['pipe', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => (out += chunk));
  const answered = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', () => resolve(out));
  });
  return { child, go: () => (child.stdin.end('go\n'), answered) };
}

test("the session's harness, with the session's key, is admitted", { skip }, async (t) => {
  const { p, sent } = await proxyFor(t);
  const harness = caller(p.url, KEY);
  p.admitProcess(harness.child.pid);
  assert.equal(await harness.go(), '200');
  assert.equal(sent.length, 1);
});

test("a tool the harness started (its child's child), with the session's key, is admitted", { skip }, async (t) => {
  const { p, sent } = await proxyFor(t);
  const harness = caller(p.url, KEY, 2);
  p.admitProcess(harness.child.pid);
  assert.equal(await harness.go(), '200');
  assert.equal(sent.length, 1);
});

test("another process of the same user, with the session's key, is refused and nothing is sent", { skip }, async (t) => {
  const { p, sent } = await proxyFor(t);
  const harness = caller(p.url, KEY);
  p.admitProcess(harness.child.pid);
  const outsider = caller(p.url, KEY);
  assert.equal(outsider.child.pid !== harness.child.pid, true);
  assert.equal(await outsider.go(), '403', 'the same user and the right key, but not a process of the session');
  assert.equal(sent.length, 0, 'the provider was never reached');
  assert.equal(await harness.go(), '200', "the session's own still passes beside it");
});

test("before any process of the session is named, the session's key admits no one", { skip }, async (t) => {
  const { p, sent } = await proxyFor(t);
  assert.equal(await caller(p.url, KEY).go(), '403');
  assert.equal(sent.length, 0);
});

test("the session's harness without the session's key is refused: the key is still required", { skip }, async (t) => {
  const { p, sent } = await proxyFor(t);
  const harness = caller(p.url, 'fake-test-key');
  p.admitProcess(harness.child.pid);
  assert.equal(await harness.go(), '401');
  assert.equal(sent.length, 0);
});

test("a pin is the process's pid and start time: the same pid, started at another time, is not it", { skip }, async (t) => {
  const { p } = await proxyFor(t, { peers: false });
  // The connection is this test's own: its holder is this process, pinned right, then as a process that had this pid
  // before (another start time).
  const port = Number(new URL(p.url).port);
  const socket = createConnection({ host: '127.0.0.1', port });
  await new Promise((resolve) => socket.once('connect', resolve));
  t.after(() => socket.destroy());
  const self = await pinOf(process.pid);
  assert.ok(self && /^\d+$/.test(self.start), 'a running process is pinned');
  const uid = process.getuid();
  // The proxy's own process is named apart (`host`, the last argument): none here, so only the pin can admit it.
  const NO_HOST = -1;
  assert.deepEqual(await peerOf(port, socket.localPort, [self], uid, NO_HOST), { ok: true, by: 'lineage' });
  const earlier = { pid: self.pid, start: String(Number(self.start) - 1) };
  assert.equal((await peerOf(port, socket.localPort, [earlier], uid, NO_HOST)).ok, false, 'the same pid, started at another time, is another process');
});

test("the proxy's own process, with the session's key, is admitted: it holds the provider's credential already", { skip }, async (t) => {
  const { p, sent } = await proxyFor(t);
  const res = await fetch(`${p.url}/v1/test`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` }, body: '{}' });
  assert.equal(res.status, 200);
  assert.equal(sent.length, 1);
});

test('without peers the key alone admits, as before', { skip }, async (t) => {
  const { p, sent } = await proxyFor(t, { peers: false });
  assert.equal(await caller(p.url, KEY).go(), '200');
  assert.equal(sent.length, 1);
});
