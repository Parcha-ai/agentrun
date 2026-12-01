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
import { addressBytes, peerOf, pinOf } from '../dist/host/peer.js';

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
/** A caller on a socket of its own: it connects from `<address>:<port>` (port 0: any), prints `PORT <its port>`, waits for a
 *  line on stdin, then sends one request with `key` and prints `STATUS <code>`. */
const RAW = `
const { connect } = require('node:net');
const [port, key, localAddress, localPort] = process.argv.slice(2);
const socket = connect({ host: '127.0.0.1', port: Number(port), localAddress, ...(Number(localPort) ? { localPort: Number(localPort) } : {}) });
socket.on('error', (e) => { process.stdout.write('ERROR ' + e.code + '\\n'); process.exit(1); });
socket.once('connect', () => {
  process.stdout.write('PORT ' + socket.localPort + '\\n');
  process.stdin.once('data', () => {
    let answer = '';
    socket.on('data', (chunk) => {
      answer += chunk;
      const status = /^HTTP\\/1\\.1 (\\d{3})/.exec(answer);
      if (status) { process.stdout.write('STATUS ' + status[1] + '\\n'); process.exit(0); }
    });
    socket.write('POST /v1/test HTTP/1.1\\r\\nhost: 127.0.0.1\\r\\ncontent-type: application/json\\r\\nauthorization: Bearer ' + key + '\\r\\ncontent-length: 2\\r\\n\\r\\n{}');
  });
});
`;
const dir = mkdtempSync(join(tmpdir(), 'proxy-peer-'));
const callerFile = join(dir, 'caller.cjs');
writeFileSync(callerFile, CALLER);
const rawFile = join(dir, 'raw.cjs');
writeFileSync(rawFile, RAW);
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));

/** Starts a raw caller from `address` (`port`: its source port, 0 for any): its pid, its source port once connected, and
 *  `go`, which sends its request and resolves to the status. */
function rawCaller(proxyPort, key, address, port = 0) {
  const child = spawn(process.execPath, [rawFile, String(proxyPort), key, address, String(port)], { stdio: ['pipe', 'pipe', 'inherit'] });
  let out = '';
  const waiters = [];
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    out += chunk;
    for (const w of waiters.splice(0)) w();
  });
  const line = (prefix) => new Promise((resolve, reject) => {
    const look = () => {
      const found = out.split('\n').find((l) => l.startsWith(prefix) || l.startsWith('ERROR'));
      if (found?.startsWith('ERROR')) return reject(new Error(`${address}:${port}: ${found}`));
      if (found) return resolve(found.slice(prefix.length));
      waiters.push(look);
    };
    look();
  });
  return { pid: child.pid, port: line('PORT ').then(Number), go: () => (child.stdin.end('go\n'), line('STATUS ')), kill: () => child.kill() };
}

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

test("another process on another loopback address, on the harness's own source port, with the session's key, is refused: the connection is matched by both ends, not by ports alone", { skip }, async (t) => {
  const { p, sent } = await proxyFor(t);
  const proxyPort = Number(new URL(p.url).port);
  const harness = rawCaller(proxyPort, KEY, '127.0.0.1');
  t.after(() => harness.kill());
  p.admitProcess(harness.pid);
  const shared = await harness.port;
  // Several addresses: which of two rows sharing the ports /proc lists first depends on the connection's hash, so a check
  // by ports alone would meet the harness's row first for some of them.
  for (let last = 2; last <= 9; last += 1) {
    const outsider = rawCaller(proxyPort, KEY, `127.0.0.${last}`, shared);
    t.after(() => outsider.kill());
    assert.equal(await outsider.port, shared, 'the outsider holds the same source port, on another address');
    assert.equal(await outsider.go(), '403', `127.0.0.${last}:${shared}, beside the harness's 127.0.0.1:${shared}`);
  }
  assert.equal(sent.length, 0, 'nothing reached the provider');
  assert.equal(await harness.go(), '200', "the harness's own connection still passes");
  assert.equal(sent.length, 1);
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
  const ends = [{ address: '127.0.0.1', port }, { address: socket.localAddress, port: socket.localPort }];
  assert.deepEqual(await peerOf(...ends, [self], uid, NO_HOST), { ok: true, by: 'lineage' });
  const earlier = { pid: self.pid, start: String(Number(self.start) - 1) };
  assert.equal((await peerOf(...ends, [earlier], uid, NO_HOST)).ok, false, 'the same pid, started at another time, is another process');
});

test("the proxy's own process, with the session's key, is admitted: it holds the provider's credential already", { skip }, async (t) => {
  const { p, sent } = await proxyFor(t);
  const res = await fetch(`${p.url}/v1/test`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` }, body: '{}' });
  assert.equal(res.status, 200);
  assert.equal(sent.length, 1);
});

test('an address reads as its 16 bytes, an IPv4 one and its IPv4-mapped IPv6 form alike', () => {
  const v4 = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 127, 0, 0, 2];
  assert.deepEqual(addressBytes('127.0.0.2'), v4);
  assert.deepEqual(addressBytes('::ffff:127.0.0.2'), v4);
  assert.deepEqual(addressBytes('::1'), [...Array(15).fill(0), 1]);
  assert.notDeepEqual(addressBytes('127.0.0.1'), v4);
  for (const wrong of ['', '127.0.0.256', '1::2::3', 'not-an-address']) assert.equal(addressBytes(wrong), undefined, wrong);
});

test('without peers the key alone admits, as before', { skip }, async (t) => {
  const { p, sent } = await proxyFor(t, { peers: false });
  assert.equal(await caller(p.url, KEY).go(), '200');
  assert.equal(sent.length, 1);
});
