// The model proxy's check of who sends the session's key (ModelProxyOptions.peers): only the exact processes the host
// named (admitProcess, by pid and start time) may hold the client's socket. Their children, the host itself, any other
// process of the same user (which can read the key in the harness's environment), and a socket with no holder are refused
// under `enforce`, and only logged under `log`. A connection the check can't attribute (no holder readable, and another
// process of the user hides its files too) is admitted under either and logged `unattributed`. Each caller is a real process of this test's
// user on Linux's /proc: a node script, or fixtures/peer-proc.py where a process has to do what node can't (hide its open
// files, fork, hand its socket over SCM_RIGHTS, close with a reset). No network: the provider is a fake fetch.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createConnection, createServer } from 'node:net';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as host from '@parcha/agentrun-kernel/host';
import { addressBytes, midExec, peerModeOf, peerOf, peerOutcome, pinOf, socketInodeNow, PEER_CHECK_ENV } from '../dist/host/peer.js';

const { startModelProxy } = host;
// Fake canaries, made here so no literal of them sits in the source: the session's key, another session's, the provider's.
const KEY = ['not', 'a', 'secret', 'canary', '1'].join('-');
const PROVIDER = ['not', 'a', 'secret', 'canary', '2'].join('-');
const OTHER_KEY = ['not', 'a', 'secret', 'canary', '3'].join('-');
const linux = (() => {
  try {
    readFileSync('/proc/self/net/tcp', 'utf8');
    return true;
  } catch {
    return false;
  }
})();
const skip = linux ? false : 'reads Linux /proc';
const python = (() => {
  try {
    return /^Python 3\.(9|1\d)\b/.test(execFileSync('python3', ['--version'], { encoding: 'utf8' }));
  } catch {
    return false;
  }
})();
const skipPy = skip || (python ? false : 'needs python3 3.9+ (prctl, SCM_RIGHTS)');
const uid = process.getuid?.();

/** Processes of this user, other than this one and its parents, whose open files this test can't read: on a host with
 *  any, the rule that refuses when a hidden process could hold the socket refuses every hidden pin too. */
function hiddenHere() {
  const mine = new Set();
  for (let at = process.pid; at > 0; ) {
    mine.add(at);
    try {
      at = Number(readFileSync(`/proc/${at}/stat`, 'utf8').split(')').at(-1).trim().split(' ')[1]);
    } catch {
      break;
    }
  }
  const hidden = [];
  for (const name of readdirSync('/proc').filter((n) => /^\d+$/.test(n))) {
    if (mine.has(Number(name))) continue;
    try {
      const ids = /^Uid:\s+(.*)$/m.exec(readFileSync(`/proc/${name}/status`, 'utf8'))?.[1].split(/\s+/).map(Number) ?? [];
      if (!ids.includes(uid)) continue;
      readdirSync(`/proc/${name}/fd`);
    } catch (error) {
      if (error.code === 'EACCES' || error.code === 'EPERM') hidden.push(Number(name));
    }
  }
  return hidden;
}
const skipHidden = skipPy || (hiddenHere().length > 0 ? 'this host runs processes of this user that hide their open files (run it in a user and pid namespace of its own)' : false);

const policy = {
  id: 'test',
  routes: [{ method: 'POST', path: '/v1/test' }],
  keyOf: (headers) => String(headers.authorization ?? '').replace(/^Bearer /, ''),
  authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
  apply: (body) => ({ ...body, model: 'session-model' }),
  usageOf: () => undefined,
};

/** A proxy for one session: `mode` enforce unless asked; every line it logs, as raw text; every request it sent on (when,
 *  and its headers); when each peer line was logged; when the provider's credential was read; the requests put to the
 *  host's booking (`admitted`, `settled`). `own`: the policy, when not the test's. `answerMs`: how long the provider takes to answer. */
async function proxyFor(t, { mode = 'enforce', key = KEY, session = 'session-a', peers, policy: own = policy, answerMs = 0, onRefused, onPeerLine } = {}) {
  const sent = [];
  const logs = [];
  const peerAt = [];
  const credentialAt = [];
  const admitted = [];
  const settled = [];
  const p = await startModelProxy({
    policy: own, model: 'session-model', origin: 'https://provider.invalid', price: () => 0,
    credential: () => (credentialAt.push(Date.now()), PROVIDER),
    log: (message, detail) => {
      logs.push(JSON.stringify([message, detail ?? null]));
      if (detail?.event === 'model_proxy.peer') {
        peerAt.push(Date.now());
        onPeerLine?.();
      }
    },
    hooks: { beforeRequest: async (request) => (admitted.push(request), {}), afterRequest: async (usage) => void settled.push(usage) },
    fetch: async (url, init) => {
      sent.push({ at: Date.now(), url: String(url), headers: { ...(init?.headers ?? {}) } });
      if (answerMs > 0) await new Promise((resolve) => setTimeout(resolve, answerMs));
      return Response.json({ ok: true, tokens: 1 });
    },
    ...(peers === null ? {} : { peers: peers ?? { mode, session } }),
    ...(onRefused ? { onRefused } : {}),
  }, key);
  t.after(() => p.close());
  const peerLines = () => logs.filter((line) => line.includes('model_proxy.peer')).map((line) => JSON.parse(line));
  return { p, sent, logs, peerLines, peerAt, credentialAt, admitted, settled, port: Number(new URL(p.url).port) };
}

/** A node caller: waits for a line on stdin, then asks the proxy with `key`, reads the whole answer, prints the status and
 *  exits at once (as a CLI does after its last answer). With `depth` it starts a child of its own instead (and that one its
 *  own, ...), and the deepest asks: a harness's child, or its child's child. */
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
    .then(async (res) => { await res.text(); process.stdout.write(String(res.status)); process.exit(0); }, (e) => { process.stderr.write(String(e)); process.exit(1); });
});
`;
const dir = mkdtempSync(join(tmpdir(), 'proxy-peer-'));
const callerFile = join(dir, 'caller.cjs');
writeFileSync(callerFile, CALLER);
const PROC = fileURLToPath(new URL('./fixtures/peer-proc.py', import.meta.url));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));

/** Starts a node caller and returns it, and `go`, which lets it ask and resolves to what it printed. */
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

/** Starts fixtures/peer-proc.py: its pid, and `run(line)`, which sends one command and resolves to the next line it
 *  answers (rejecting on an ERROR line). `next()` waits for a line without sending anything. */
function proc(t, { pipe = false } = {}) {
  // With `pipe`, its stdin is a pipe (from cat), not the unix socket node gives a child.
  const child = pipe
    ? spawn('sh', ['-c', 'cat | exec python3 "$0"', PROC], { stdio: ['pipe', 'pipe', 'inherit'], detached: true })
    : spawn('python3', [PROC], { stdio: ['pipe', 'pipe', 'inherit'] });
  if (pipe) t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} });
  t.after(() => child.kill('SIGKILL'));
  let out = '';
  const waiting = [];
  const drain = () => {
    let at;
    while (waiting.length > 0 && (at = out.indexOf('\n')) >= 0) {
      const line = out.slice(0, at);
      out = out.slice(at + 1);
      const { resolve, reject } = waiting.shift();
      if (line.startsWith('ERROR')) reject(new Error(line));
      else resolve(line);
    }
  };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    out += chunk;
    drain();
  });
  const next = () => new Promise((resolve, reject) => {
    waiting.push({ resolve, reject });
    drain();
  });
  const run = (line) => {
    const answer = next();
    child.stdin.write(`${line}\n`);
    return answer;
  };
  return { pid: child.pid, run, next };
}

/** fixtures/peer-proc.py connected to `port` (from `address:local`, when given): the process and its source port. */
async function connected(t, port, address, local) {
  const p = proc(t);
  const answer = await p.run(address ? `connect ${port} ${address} ${local}` : `connect ${port}`);
  return { ...p, local: Number(answer.split(' ')[1]) };
}

const status = async (p, key = KEY) => (await p.run(`request ${key}`)).split(' ')[1];

/** One test server of this process's, each accepted socket kept with its inode (as the proxy reads it) and its ends. */
async function serverFor(t) {
  const accepted = [];
  const server = createServer((socket) => {
    accepted.push({ socket, inode: socketInodeNow(socket), ends: { proxy: { address: socket.localAddress, port: socket.localPort }, client: { address: socket.remoteAddress, port: socket.remotePort } } });
    socket.on('error', () => {});
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { for (const a of accepted) a.socket.destroy(); server.close(resolve); }));
  const next = async (count) => {
    while (accepted.length < count) await new Promise((resolve) => setTimeout(resolve, 10));
    return accepted[count - 1];
  };
  return { port: server.address().port, next };
}

const pinned = async (pid) => {
  const pin = await pinOf(pid);
  assert.ok(pin, `${pid} is running`);
  return pin;
};

/** No line the proxy logged holds a key: the session's, another session's, or the provider's. */
function noKeyIn(logs) {
  const raw = logs.join('\n');
  for (const secret of [KEY, OTHER_KEY, PROVIDER]) assert.equal(raw.includes(secret), false, 'a key in the log');
}

test("the pinned process, with the session's key, is admitted: over several connections, each checked", { skip: skipPy }, async (t) => {
  const { p, port, sent, peerLines } = await proxyFor(t);
  const harness = proc(t);
  p.admitProcess(harness.pid);
  for (let i = 0; i < 3; i += 1) {
    await harness.run(`connect ${port}`);
    assert.equal(await status(harness), '200', `connection ${i + 1}`);
    assert.equal(await status(harness), '200', `connection ${i + 1}, its second request`);
  }
  assert.equal(sent.length, 6);
  assert.deepEqual(peerLines(), [], 'nothing to log');
});

test("a process the host names by a promise (the harness a wrapper it started forks) is admitted once the promise settles: a check waits for it, and a promise of no process admits no one", { skip: skipPy }, async (t) => {
  const { p, port, sent } = await proxyFor(t);
  const harness = proc(t);
  let tell;
  p.admitProcess(new Promise((resolve) => (tell = resolve)));
  await harness.run(`connect ${port}`);
  const asked = status(harness);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(sent.length, 0, 'nothing is sent while the pid is unknown');
  tell(harness.pid);
  assert.equal(await asked, '200');
  assert.equal(sent.length, 1);

  const none = await proxyFor(t);
  none.p.admitProcess(Promise.resolve(undefined));
  const outsider = await connected(t, none.port);
  assert.equal(await status(outsider), '403');
  assert.equal(none.sent.length, 0);
});

for (const gone of ['the proxy closes', 'its client leaves']) {
  test(`${gone} while the check runs: the provider's credential is never read, nothing is sent, and nothing is booked or held`, { skip }, async (t) => {
    const read = Promise.withResolvers();
    const judged = Promise.withResolvers();
    const own = { ...policy, apply: (body) => (read.resolve(), policy.apply(body)) };
    const { p, sent, peerLines, credentialAt, admitted, settled } = await proxyFor(t, { policy: own, onPeerLine: judged.resolve });
    // The session's own process asks, as an agent that runs in the host's process does.
    let tell;
    p.admitProcess(new Promise((resolve) => (tell = resolve)));
    const client = new AbortController();
    const asked = fetch(`${p.url}/v1/test`, { method: 'POST', signal: client.signal, headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' }, body: '{}' }).then((r) => r.status, () => 'none');
    // The proxy has the whole request, and its check waits for the process it may come from.
    await read.promise;
    if (gone === 'the proxy closes') await p.close();
    else client.abort();
    assert.equal(await asked, 'none', 'no answer came');
    tell(process.pid);
    await judged.promise;
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(peerLines().map(([, line]) => [line.verdict, line.reason]), [['refused', 'inode-not-found']], 'its connection is gone, so it has no caller');
    assert.deepEqual([credentialAt.length, sent.length, admitted.length, settled.length], [0, 0, 0, 0]);
  });
}

test("another process of the same user, with the session's key, is refused, nothing is sent, and one line says why without the key", { skip: skipPy }, async (t) => {
  const { p, port, sent, logs, peerLines } = await proxyFor(t);
  const harness = await connected(t, port);
  p.admitProcess(harness.pid);
  const outsider = await connected(t, port);
  assert.equal(await status(outsider), '403');
  assert.equal(sent.length, 0, 'the provider was never asked');
  const lines = peerLines();
  assert.equal(lines.length, 1, 'one line for the connection');
  const [, detail] = lines[0];
  assert.equal(detail.verdict, 'refused');
  assert.equal(detail.reason, 'pid-chain');
  assert.equal(detail.session, 'session-a');
  assert.equal(detail.uid, uid);
  assert.match(detail.inode, /^\d+$/);
  assert.deepEqual(detail.holders.map((h) => h.pid), [outsider.pid]);
  assert.match(detail.holders[0].start, /^\d+$/);
  noKeyIn(logs);
  assert.equal(await status(harness), '200', "the session's own still passes beside it");
});

test("the peer log names a holder by its program, never its arguments", { skip }, async (t) => {
  const argument = ['sk', 'sample'.repeat(8)].join('-');
  for (const mode of ['enforce', 'log']) {
    let pid, comm;
    const { p, logs, peerLines } = await proxyFor(t, {
      key: argument,
      mode,
      onPeerLine: () => { comm = readFileSync(`/proc/${pid}/comm`, 'utf8').trim(); },
    });
    const client = caller(p.url, argument);
    t.after(() => client.child.kill());
    pid = client.child.pid;
    const pin = await pinOf(pid);
    assert.ok(pin);

    assert.equal(await client.go(), mode === 'enforce' ? '403' : '200');
    assert.ok(logs.every((line) => !line.includes(argument)));
    assert.ok(comm, 'the holder still has its program name when the proxy logs the verdict');
    const lines = peerLines();
    assert.equal(lines.length, 1);
    assert.equal(lines[0][1].verdict, mode === 'enforce' ? 'refused' : 'would_refuse');
    assert.deepEqual(lines[0][1].holders, [{ ...pin, ppid: process.pid, comm }]);
  }
});

test("a child of the pinned process (a code-mode host, a CLI's own re-exec), and its child, with the session's key, are refused", { skip }, async (t) => {
  const { p, sent } = await proxyFor(t);
  for (const depth of [1, 2]) {
    const harness = caller(p.url, KEY, depth);
    p.admitProcess(harness.child.pid);
    assert.equal(await harness.go(), '403', `depth ${depth}`);
  }
  assert.equal(sent.length, 0);
});

test("the host that runs the proxy (and an SDK in it), with the session's key, is refused: it is not the session's process", { skip }, async (t) => {
  const { p, sent, peerLines } = await proxyFor(t);
  const res = await fetch(`${p.url}/v1/test`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` }, body: '{}' });
  assert.equal(res.status, 403);
  assert.equal(sent.length, 0);
  assert.deepEqual(peerLines()[0][1].holders.map((h) => h.pid), [process.pid]);
});

test("before any process of the session is named, the session's key admits no one", { skip }, async (t) => {
  const { p, sent } = await proxyFor(t);
  assert.equal(await caller(p.url, KEY).go(), '403');
  assert.equal(sent.length, 0);
});

test("the pinned process without the session's key is refused: the key is still required", { skip }, async (t) => {
  const { p, sent } = await proxyFor(t);
  const harness = caller(p.url, 'fake-test-key');
  p.admitProcess(harness.child.pid);
  assert.equal(await harness.go(), '401');
  assert.equal(sent.length, 0);
});

test("a pin is a pid and a start time: the same pid, started at another time, holds nothing of the session's", { skip: skipPy }, async (t) => {
  const server = await serverFor(t);
  const harness = await connected(t, server.port);
  const { inode, ends } = await server.next(1);
  const pin = await pinned(harness.pid);
  assert.equal((await peerOf({ socket: inode, ...ends }, [pin], uid)).step, 'pinned');
  const earlier = { pid: pin.pid, start: String(Number(pin.start) - 1) };
  const verdict = await peerOf({ socket: inode, ...ends }, [earlier], uid);
  assert.deepEqual([verdict.ok, verdict.step], [false, 'pid-chain'], 'the same pid, started at another time, is another process');
});

test("each session's key is checked against that session's pins: one session's process with another's key is refused; both sessions' own pass", { skip: skipPy }, async (t) => {
  const a = await proxyFor(t, { session: 'session-a' });
  const b = await proxyFor(t, { key: OTHER_KEY, session: 'session-b' });
  const harnessA = proc(t);
  const harnessB = proc(t);
  a.p.admitProcess(harnessA.pid);
  b.p.admitProcess(harnessB.pid);
  await harnessA.run(`connect ${b.port}`);
  assert.equal(await status(harnessA, OTHER_KEY), '403', "session a's process, with session b's key, at b's proxy");
  assert.equal(b.sent.length, 0);
  assert.equal(b.peerLines()[0][1].session, 'session-b');
  await harnessA.run(`connect ${a.port}`);
  await harnessB.run(`connect ${b.port}`);
  assert.equal(await status(harnessA), '200');
  assert.equal(await status(harnessB, OTHER_KEY), '200');
  noKeyIn([...a.logs, ...b.logs]);
});

test("another process on another loopback address, on the pinned process's own source port, with the session's key, is refused: the connection is matched by both ends", { skip: skipPy }, async (t) => {
  const { p, port, sent } = await proxyFor(t);
  const harness = await connected(t, port, '127.0.0.1', 0);
  p.admitProcess(harness.pid);
  // Several addresses: which of two rows sharing the ports /proc lists first depends on the connection's hash, so a check
  // by ports alone would meet the harness's row first for some of them.
  for (let last = 2; last <= 9; last += 1) {
    const outsider = await connected(t, port, `127.0.0.${last}`, harness.local);
    assert.equal(outsider.local, harness.local, 'the outsider holds the same source port, on another address');
    assert.equal(await status(outsider), '403', `127.0.0.${last}:${harness.local}`);
  }
  assert.equal(sent.length, 0);
  assert.equal(await status(harness), '200');
});

test("a socket the pinned process shares with its forked child is refused: every holder must be a pin", { skip: skipPy }, async (t) => {
  const { p, port, sent, peerLines } = await proxyFor(t);
  const harness = proc(t);
  p.admitProcess(harness.pid);
  await harness.run(`connect ${port}`);
  const child = Number((await harness.run('fork')).split(' ')[1]);
  t.after(() => { try { process.kill(child, 'SIGKILL'); } catch {} });
  assert.equal(await status(harness), '403', 'the pinned process asks, but its child holds the socket too');
  assert.equal(sent.length, 0);
  assert.deepEqual(peerLines()[0][1].holders.map((h) => h.pid).sort(), [harness.pid, child].sort());
  // A pin's own child may be between fork and exec, so the check looked again, every time it may, before it refused.
  assert.equal(peerLines()[0][1].rescans, 10);
});

/** What `pid` runs: a child forked and not yet exec'd runs its parent's program. */
const exeOf = (pid) => { try { return readlinkSync(`/proc/${pid}/exe`); } catch { return undefined; } };

test("a socket the pinned process's child holds only between fork and exec (a CLI starting a tool) is admitted once the child has exec'd: the check looks again", { skip: skipPy }, async (t) => {
  const { p, port, sent, peerLines } = await proxyFor(t);
  const harness = proc(t);
  p.admitProcess(harness.pid);
  await harness.run(`connect ${port}`);
  // The request goes while the child still holds the copy it forked with; it lets go 600 ms later, as it execs.
  const child = Number((await harness.run('spawn 600')).split(' ')[1]);
  t.after(() => { try { process.kill(child, 'SIGKILL'); } catch {} });
  assert.equal(await status(harness), '200', "the pinned process asks; its child held the socket only until exec");
  assert.equal(sent.length, 1);
  assert.deepEqual(peerLines(), []);
});

test("the check admits a socket the pin's child holds between fork and exec only after looking again: the wait is what admits it", { skip: skipPy }, async (t) => {
  const server = await serverFor(t);
  const harness = await connected(t, server.port);
  const { inode, ends } = await server.next(1);
  const child = Number((await harness.run('spawn 600')).split(' ')[1]);
  t.after(() => { try { process.kill(child, 'SIGKILL'); } catch {} });
  assert.equal(exeOf(child), exeOf(harness.pid), 'the child has not exec\'d yet when the check starts');
  const verdict = await peerOf({ socket: inode, ...ends }, [await pinned(harness.pid)], uid);
  assert.deepEqual([verdict.ok, verdict.step], [true, 'pinned'], JSON.stringify(verdict));
  assert.ok(verdict.rescans > 0, `the check looked again (rescans: ${verdict.rescans})`);
  assert.notEqual(exeOf(child), exeOf(harness.pid), 'the child had exec\'d by the time it was admitted');
});

/** Waits (at most 10 s) until `ready()` says so. */
const until = async (ready, what) => {
  for (const end = Date.now() + 10_000; !ready(); await new Promise((resolve) => setTimeout(resolve, 20))) assert.ok(Date.now() < end, what);
};

/** The test's policy, with a provider count (sent with the provider's credential headers, as Anthropic's is) and `seen`
 *  told when the body is applied and when the credential's headers are laid. */
const countingPolicy = (seen) => ({
  ...policy,
  countInput: { origin: 'https://provider.invalid', path: '/v1/count', body: (body) => body, headers: (sent) => sent, tokensOf: (answer) => answer.tokens },
  apply: (body) => (seen.applied?.(), { ...body, model: 'session-model' }),
  authHeaders: (credential) => (seen.laid?.(), { authorization: `Bearer ${credential}` }),
});

test("log-only, a request does not wait for the check: it is sent on, and its answer's head and first bytes reach the client, before a verdict that takes its waits; only the answer's end waits for the verdict, logged once", { skip: skipPy }, async (t) => {
  const { p, port, sent, peerLines, peerAt } = await proxyFor(t, { mode: 'log' });
  const harness = proc(t);
  p.admitProcess(harness.pid);
  await harness.run(`connect ${port}`);
  // Its forked child holds the socket too and never execs: the check looks again every time it may (about 1.2 s in all)
  // before it would refuse.
  const child = Number((await harness.run('fork')).split(' ')[1]);
  t.after(() => { try { process.kill(child, 'SIGKILL'); } catch {} });
  const asked = Date.now();
  const [, code, headAt, firstAt, endAt] = (await harness.run(`timed ${KEY}`)).split(' ').map((word, at) => (at > 1 ? Number(word) : word));
  assert.equal(code, '200');
  assert.equal(sent.length, 1, 'sent on');
  assert.equal(peerLines().length, 1, 'the verdict landed before the answer ended');
  const [, detail] = peerLines()[0];
  assert.deepEqual([detail.verdict, detail.reason, detail.rescans], ['would_refuse', 'pid-chain', 10]);
  assert.ok(sent[0].at < peerAt[0], `sent on (${sent[0].at}) before the verdict (${peerAt[0]})`);
  assert.ok(firstAt < peerAt[0], `the head (${headAt}) and first bytes (${firstAt}) before the verdict (${peerAt[0]})`);
  assert.ok(firstAt - asked < 500, `the first bytes ${firstAt - asked} ms after the ask: not held`);
  assert.ok(endAt >= peerAt[0], `the end (${endAt}) not before the verdict (${peerAt[0]})`);
  const again = Date.now();
  const [, code2, , first2, end2] = (await harness.run(`timed ${KEY}`)).split(' ').map((word, at) => (at > 1 ? Number(word) : word));
  assert.equal(code2, '200', 'the same connection again');
  assert.ok(end2 - again < 500 && first2 <= end2, `its verdict already in, nothing held (${end2 - again} ms)`);
  assert.equal(peerLines().length, 1, 'one line for the connection');
});

test("log-only, a provider that answers at once and a client that exits as soon as it has read its answer: the verdict still finds the client and names it", { skip: skipPy }, async (t) => {
  const { p, sent, peerLines } = await proxyFor(t, { mode: 'log' });
  p.admitProcess(proc(t).pid);
  const outsider = caller(p.url, KEY);
  assert.equal(await outsider.go(), '200');
  assert.equal(sent.length, 1);
  await until(() => peerLines().length > 0, 'the verdict is logged');
  const [, detail] = peerLines()[0];
  assert.equal(detail.verdict, 'would_refuse');
  assert.notEqual(detail.reason, 'inode-not-found', 'the client was still there when its socket was read');
  assert.deepEqual(detail.holders.map((pin) => pin.pid), [outsider.child.pid], 'the line names the client that sent the key');
});

test("enforced, a verdict that refuses is awaited before the provider's credential is read: nothing is sent, not even its token count, though the body was read and applied while the check ran", { skip: skipPy }, async (t) => {
  const seen = { applied: [], laid: [] };
  const own = countingPolicy({ applied: () => seen.applied.push(Date.now()), laid: () => seen.laid.push(Date.now()) });
  const { p, port, sent, peerLines, peerAt, credentialAt } = await proxyFor(t, { policy: own });
  const harness = proc(t);
  p.admitProcess(harness.pid);
  await harness.run(`connect ${port}`);
  const child = Number((await harness.run('fork')).split(' ')[1]);
  t.after(() => { try { process.kill(child, 'SIGKILL'); } catch {} });
  assert.equal(await status(harness), '403');
  assert.deepEqual(sent, [], 'no request and no count reached the provider');
  assert.deepEqual([credentialAt, seen.laid], [[], []], 'the credential was never read, and no header of it laid');
  const [, detail] = peerLines()[0];
  assert.deepEqual([detail.verdict, detail.reason, detail.rescans], ['refused', 'pid-chain', 10]);
  assert.equal(seen.applied.length, 1, 'the body was read and applied');
  assert.ok(seen.applied[0] < peerAt[0], `applied (${seen.applied[0]}) before the verdict (${peerAt[0]})`);
});

test("enforced, a body the policy refuses is refused to the session's own process in the policy's words, and to another process only as not the session's", { skip: skipPy }, async (t) => {
  const { p, port, sent } = await proxyFor(t, { policy: { ...policy, apply: () => { throw new Error('not this body'); } } });
  const harness = await connected(t, port);
  p.admitProcess(harness.pid);
  const outsider = await connected(t, port);
  assert.equal(await status(outsider), '403', 'another process learns nothing of the body');
  assert.equal(await status(harness), '400', "the session's own is told its body was refused");
  assert.equal(sent.length, 0);
});

test("enforced, a verdict that admits after its waits: the body is applied while the check still waits, the credential is laid only once it admitted, and the count and the request carry it", { skip: skipPy }, async (t) => {
  let child;
  let parent;
  const seen = { applied: [], laid: [] };
  const own = countingPolicy({ applied: () => seen.applied.push(exeOf(child) === parent), laid: () => seen.laid.push(exeOf(child) === parent) });
  const { p, port, sent, peerLines } = await proxyFor(t, { policy: own });
  const harness = proc(t);
  p.admitProcess(harness.pid);
  await harness.run(`connect ${port}`);
  parent = exeOf(harness.pid);
  // Its child holds the socket until it execs, 600 ms on: the check admits only after it looked again then.
  child = Number((await harness.run('spawn 600')).split(' ')[1]);
  t.after(() => { try { process.kill(child, 'SIGKILL'); } catch {} });
  assert.equal(await status(harness), '200');
  assert.deepEqual(seen.applied, [true], 'applied while the child had not exec\'d: before the verdict');
  assert.equal(seen.laid[0], false, 'the credential laid after the child exec\'d: after the verdict');
  assert.deepEqual(sent.map((s) => [new URL(s.url).pathname, s.headers.authorization]), [['/v1/count', `Bearer ${PROVIDER}`], ['/v1/test', `Bearer ${PROVIDER}`]]);
  assert.deepEqual(peerLines(), []);
});

test("a socket the pinned process's child keeps across exec is refused at the first look, with no wait: only a child that has not exec'd is waited for", { skip: skipPy }, async (t) => {
  const { p, port, sent, peerLines } = await proxyFor(t);
  const harness = proc(t);
  p.admitProcess(harness.pid);
  await harness.run(`connect ${port}`);
  // The child execs into another program at once and keeps the socket until the test ends. It is refused at the first
  // look: a proxy that waited for it would refuse after its rescans (asserted none below). A release on a timer raced the
  // scan itself, which on a host with many processes outlasts a short one and reads a child that has let go.
  const child = Number((await harness.run('exec-keep keep')).split(' ')[1]);
  t.after(() => { try { process.kill(child, 'SIGKILL'); } catch {} });
  const parent = exeOf(harness.pid);
  for (let i = 0; i < 200 && exeOf(child) === parent; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.notEqual(exeOf(child), parent, 'the child has exec\'d before the request goes');
  assert.equal(await status(harness), '403', "the pinned process asks while its exec'd child holds the socket");
  assert.equal(sent.length, 0);
  assert.deepEqual(peerLines()[0][1].holders.map((h) => h.pid).sort(), [harness.pid, child].sort());
  assert.equal(peerLines()[0][1].rescans, undefined, 'refused with no wait');
});

/** Whether the first thread of `pid` has ended while another lives on, from /proc/<pid>/stat: its state and its threads. */
const firstThreadEnded = (pid) => { try { const fields = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1).split(' '); return fields[0] === 'Z' && Number(fields[17]) > 1; } catch { return false; } };
const untilFirstThreadEnded = async (pid) => {
  for (let i = 0; i < 1000 && !firstThreadEnded(pid); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(firstThreadEnded(pid), `the first thread of ${pid} has ended and another lives on`);
};

test("a socket the pinned process's child keeps across exec is refused at the first look also once the child's first thread has ended and another lives on", { skip: skipPy }, async (t) => {
  const { p, port, sent, peerLines } = await proxyFor(t);
  const harness = proc(t);
  p.admitProcess(harness.pid);
  await harness.run(`connect ${port}`);
  const child = Number((await harness.run('exec-keep-threaded')).split(' ')[1]);
  t.after(() => { try { process.kill(child, 'SIGKILL'); } catch {} });
  await untilFirstThreadEnded(child);
  assert.equal(await status(harness), '403', 'the pinned process asks while a thread of its child holds the socket');
  assert.equal(sent.length, 0);
  assert.deepEqual(peerLines()[0][1].holders.map((h) => h.pid).sort(), [harness.pid, child].sort());
  assert.equal(peerLines()[0][1].rescans, undefined, 'refused with no wait');
});

test('a pin whose first thread has ended is read by the threads that live on', { skip: skipPy }, async (t) => {
  const server = await serverFor(t);
  const child = spawn('python3', ['-c', `import ctypes, socket, threading, time
sock = socket.create_connection(("127.0.0.1", ${server.port}))
threading.Thread(target=time.sleep, args=(120,)).start()
ctypes.CDLL(None).pthread_exit(None)`], { stdio: 'inherit' });
  t.after(() => child.kill('SIGKILL'));
  const { inode, ends } = await server.next(1);
  await untilFirstThreadEnded(child.pid);
  const pin = await pinned(child.pid);
  const verdict = await peerOf({ socket: inode, ...ends }, [pin], uid);
  assert.deepEqual([verdict.ok, verdict.step, verdict.holders], [true, 'pinned', [pin]]);
});

/** Whether `pid`'s descriptor `fd` is close-on-exec, from its flags in /proc. */
const cloexecOf = (pid, fd) => { try { return (Number.parseInt(/^flags:\s+([0-7]+)$/m.exec(readFileSync(`/proc/${pid}/fdinfo/${fd}`, 'utf8'))[1], 8) & 0o2000000) !== 0; } catch { return false; } };

test("a socket the pinned process's child keeps across exec and marks close-on-exec again is still refused at the first look: only a child in the middle of its exec, whose words are not laid out yet, is waited for", { skip: skipPy }, async (t) => {
  const { p, port, sent, peerLines } = await proxyFor(t);
  const harness = proc(t);
  p.admitProcess(harness.pid);
  await harness.run(`connect ${port}`);
  // The child execs into another program at once, keeps the socket, and marks it close-on-exec as a child's copy is
  // marked in the middle of its exec, and keeps it until the test ends.
  const child = Number((await harness.run('exec-keep-cloexec keep')).split(' ')[1]);
  t.after(() => { try { process.kill(child, 'SIGKILL'); } catch {} });
  for (let i = 0; i < 400 && !cloexecOf(child, 9); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(cloexecOf(child, 9), "the exec'd child holds the socket close-on-exec before the request goes");
  assert.notEqual(readFileSync(`/proc/${child}/cmdline`).length, 0, 'its words are laid out: it is past its exec');
  assert.equal(await status(harness), '403', "the pinned process asks while its exec'd child holds the socket");
  assert.equal(sent.length, 0);
  assert.deepEqual(peerLines()[0][1].holders.map((h) => h.pid).sort(), [harness.pid, child].sort());
  assert.equal(peerLines()[0][1].rescans, undefined, 'refused with no wait');
});

test("a holder that runs another program than its pin is waited for only in the middle of its exec: no words laid out yet, every copy of the socket close-on-exec, in the proxy's own user namespace", () => {
  const mid = { cmdline: 0, cloexec: [true], userNs: true };
  assert.equal(midExec(mid), true, 'the kernel gave it the new program and has not closed its close-on-exec copies yet');
  assert.equal(midExec({ ...mid, cloexec: [true, true] }), true, 'every copy close-on-exec');
  assert.equal(midExec({ ...mid, cmdline: 24 }), false, "its words are laid out: the new program runs, and kept the socket");
  assert.equal(midExec({ ...mid, cmdline: undefined }), false, 'its words could not be read');
  assert.equal(midExec({ ...mid, cloexec: [false] }), false, 'a copy that is not close-on-exec survives the exec');
  assert.equal(midExec({ ...mid, cloexec: [true, false] }), false, 'one copy that survives is enough');
  assert.equal(midExec({ ...mid, cloexec: [] }), false, 'it holds no copy that could be read');
  assert.equal(midExec({ ...mid, userNs: false }), false, 'in a user namespace of its own, a process can empty its own words');
  // The kernel clears the marks of the copies it closes before it closes them: one it has yet to close reads as not
  // close-on-exec, and the pin's copy at the same number says what it was.
  assert.equal(midExec({ ...mid, cloexec: [false], pinned: [true] }), true, "the kernel cleared its mark on its way to closing it: the pin's copy is close-on-exec");
  assert.equal(midExec({ ...mid, cloexec: [false], pinned: [false] }), false, "neither its copy nor the pin's is close-on-exec: it survives the exec");
  assert.equal(midExec({ ...mid, cloexec: [true, false], pinned: [true, false] }), false, 'one copy that survives is enough, whatever the others');
  assert.equal(midExec({ ...mid, cloexec: [true], pinned: [false] }), true, 'its own mark is enough');
  assert.equal(midExec({ ...mid, cloexec: [false], pinned: [true], cmdline: 24 }), false, "its words are laid out: the pin's mark no longer says what its copy is");
});

test("a socket the pinned process hands to another process (SCM_RIGHTS) is refused from it", { skip: skipPy }, async (t) => {
  const { p, port, sent, peerLines } = await proxyFor(t);
  const harness = proc(t);
  p.admitProcess(harness.pid);
  await harness.run(`connect ${port}`);
  const path = join(dir, `hand-${process.hrtime.bigint()}.sock`);
  assert.equal(await harness.run(`give ${path}`), 'LISTENING');
  const gave = harness.next();
  const outsider = proc(t);
  assert.equal(await outsider.run(`take ${path}`), 'TOOK');
  assert.equal(await gave, 'GAVE');
  assert.equal(await status(outsider), '403');
  assert.equal(sent.length, 0);
  // The outsider is no pin's child: refused at the first look, with no wait.
  assert.equal(peerLines()[0][1].rescans, undefined);
});

test("a connection whose client reset it, and whose ends a pinned process then took, is not the pinned process's: the match is on the proxy's own socket", { skip: skipPy }, async (t) => {
  const server = await serverFor(t);
  const outsider = await connected(t, server.port, '127.0.0.1', 0);
  const first = await server.next(1);
  assert.equal(await outsider.run('rst'), 'OK');
  // The proxy's side of it, closed by the reset.
  await new Promise((resolve) => (first.socket.destroyed ? resolve() : first.socket.once('close', resolve)));
  const vanished = await peerOf({ socket: first.inode, ...first.ends }, [], uid);
  assert.deepEqual([vanished.ok, vanished.step], [false, 'inode-not-found'], 'a connection that is gone refuses; it never admits');
  const harness = await connected(t, server.port, '127.0.0.1', outsider.local);
  assert.equal(harness.local, outsider.local, 'the same ends, taken again');
  const second = await server.next(2);
  assert.notEqual(second.inode, first.inode, 'another socket');
  const pin = await pinned(harness.pid);
  assert.equal((await peerOf({ socket: second.inode, ...second.ends }, [pin], uid)).step, 'pinned', 'its own connection is the pinned process');
  const old = await peerOf({ socket: first.inode, ...first.ends }, [pin], uid);
  assert.deepEqual([old.ok, old.step], [false, 'inode-not-found'], "the reset connection's request is not the pinned process's");
});

test("a socket no process holds (in flight on a unix socket) is refused: there must be a holder", { skip: skipPy }, async (t) => {
  const server = await serverFor(t);
  const harness = proc(t);
  const outsider = await connected(t, server.port);
  const { inode, ends } = await server.next(1);
  assert.equal(await outsider.run('stash'), 'STASHED');
  const verdict = await peerOf({ socket: inode, ...ends }, [await pinned(harness.pid)], uid);
  assert.deepEqual([verdict.ok, verdict.step, verdict.holders], [false, 'no-holder', []]);
});

test("enforced, a process that hides its open files and calls with the session's key while the session's pin hides its own is unattributed: admitted, and the line names it", { skip: skipPy }, async (t) => {
  // Other processes of the user may hide their files on this host too: they leave it unattributed, and the line is read
  // for the outsider's entry.
  const { p, port, sent, logs, peerLines } = await proxyFor(t);
  const harness = proc(t);
  p.admitProcess(harness.pid);
  assert.equal(await harness.run('nodump'), 'OK', 'a pin from an unreadable binary');
  const outsider = proc(t);
  assert.equal(await outsider.run('nodump'), 'OK');
  await outsider.run(`connect ${port}`);
  assert.equal(await status(outsider), '200', 'the check cannot say which hidden process holds it');
  assert.equal(sent.length, 1);
  assert.equal(peerLines().length, 1);
  const [message, detail] = peerLines()[0];
  assert.deepEqual([detail.verdict, detail.reason], ['unattributed', 'unreadable-unknown-pid']);
  assert.match(message, /admitted the session's key from a process the check can't name/);
  assert.ok(detail.unknown.some((u) => u.pid === outsider.pid), 'the outsider is named');
  assert.ok(!detail.unknown.some((u) => u.pid === harness.pid), 'the pin is never unknown');
  noKeyIn(logs);
});

test("the line places each process that hides its files by its parent and its name, and names the host the check let hide: nothing else of them", { skip: skipPy }, async (t) => {
  // Other processes of the user may hide their files on this host too: the line is read for the outsider's entry only.
  const { p, port, logs, peerLines } = await proxyFor(t);
  const harness = proc(t);
  p.admitProcess(harness.pid);
  assert.equal(await harness.run('nodump'), 'OK');
  const outsider = proc(t);
  assert.equal(await outsider.run('nodump'), 'OK');
  await outsider.run(`connect ${port}`);
  assert.equal(await status(outsider), '200');
  const [, detail] = peerLines()[0];
  assert.deepEqual([detail.verdict, detail.reason], ['unattributed', 'unreadable-unknown-pid']);
  const named = detail.unknown.find((u) => u.pid === outsider.pid);
  assert.deepEqual(Object.keys(named).sort(), ['comm', 'pid', 'ppid', 'start']);
  assert.deepEqual([named.ppid, named.comm], [process.pid, 'python3']);
  // This process, then each parent to the first.
  assert.equal(detail.host[0].pid, process.pid);
  assert.equal(detail.host.at(-1).ppid, 0);
  for (const [at, each] of detail.host.entries()) {
    assert.deepEqual(Object.keys(each).sort(), ['comm', 'pid', 'ppid', 'start']);
    if (at > 0) assert.equal(each.pid, detail.host[at - 1].ppid);
  }
  assert.ok(!detail.unknown.some((u) => detail.host.some((h) => h.pid === u.pid && h.start === u.start)), 'the host is never unknown');
  noKeyIn(logs);
});

test("two sessions whose pins both hide their open files: one session's pin, with the other's key, is unattributed: admitted, and the line names it", { skip: skipPy }, async (t) => {
  const a = await proxyFor(t, { session: 'session-a' });
  const b = await proxyFor(t, { key: OTHER_KEY, session: 'session-b' });
  const harnessA = proc(t);
  const harnessB = proc(t);
  a.p.admitProcess(harnessA.pid);
  b.p.admitProcess(harnessB.pid);
  assert.equal(await harnessA.run('nodump'), 'OK');
  assert.equal(await harnessB.run('nodump'), 'OK');
  await harnessB.run(`connect ${a.port}`);
  assert.equal(await status(harnessB), '200', "session b's pin, with session a's key, at a's proxy: the check can't name it");
  assert.equal(a.sent.length, 1);
  const [, detail] = a.peerLines()[0];
  assert.deepEqual([detail.session, detail.verdict, detail.reason], ['session-a', 'unattributed', 'unreadable-unknown-pid']);
  assert.ok(detail.unknown.some((u) => u.pid === harnessB.pid), "session b's pin is named");
  assert.ok(!detail.unknown.some((u) => u.pid === harnessA.pid), "session a's own pin is never unknown");
  noKeyIn([...a.logs, ...b.logs]);
});

test("a pin that hides its open files (an unreadable binary) is admitted when no other process of the user hides its own", { skip: skipHidden }, async (t) => {
  const { p, port, sent, peerLines } = await proxyFor(t);
  const harness = proc(t);
  p.admitProcess(harness.pid);
  assert.equal(await harness.run('nodump'), 'OK');
  await harness.run(`connect ${port}`);
  assert.equal(await status(harness), '200');
  assert.equal(sent.length, 1);
  assert.deepEqual(peerLines(), []);
});

test("a process that hides its open files is refused when the session's pin can be read: the pin doesn't hold its socket", { skip: skipPy }, async (t) => {
  const { p, port, sent, peerLines } = await proxyFor(t);
  const harness = proc(t);
  p.admitProcess(harness.pid);
  const outsider = proc(t);
  assert.equal(await outsider.run('nodump'), 'OK');
  await outsider.run(`connect ${port}`);
  assert.equal(await status(outsider), '403');
  assert.equal(sent.length, 0);
  assert.equal(peerLines()[0][1].reason, 'no-holder');
});

test("an outsider can make a pinned process ask for it by writing into a pipe it reads, through /proc/<pid>/fd (the Known gap): not a node child's stdin, and not a pin that hides its files", { skip: skipPy }, async (t) => {
  // What it takes to make a pinned process send a request of the outsider's: write into a pipe it reads through
  // /proc/<pid>/fd/<n>, which the kernel opens for a process of the same user while the pin is dumpable; or trace it.
  const { p, port, sent } = await proxyFor(t);
  // A process started as a session machine starts one (node's stdio): its stdin is a unix socket, which /proc won't open.
  const spawned = proc(t);
  p.admitProcess(spawned.pid);
  assert.throws(() => writeFileSync(`/proc/${spawned.pid}/fd/0`, `request ${KEY}\n`), (error) => error.code === 'ENXIO');
  // A pinned process that reads a pipe.
  const reader = proc(t, { pipe: true });
  const pid = Number((await reader.run('pid')).split(' ')[1]);
  p.admitProcess(pid);
  await reader.run(`connect ${port}`);
  writeFileSync(`/proc/${pid}/fd/0`, `request ${KEY}\n`);
  assert.equal(await reader.next(), 'STATUS 200', 'the line the outsider wrote was read, and the pinned process asked');
  assert.equal(sent.length, 1, 'the peer check does not stop this route');
  assert.equal(await reader.run('nodump'), 'OK');
  assert.throws(() => writeFileSync(`/proc/${pid}/fd/0`, 'exit\n'), (error) => error.code === 'EACCES' || error.code === 'EPERM', 'once it hides its files, the route is closed');
});

test("a socket of the session's run user, when that is another user, is admitted on its key alone; a socket of any other user is refused", { skip: skipPy }, async (t) => {
  // Pinned as it is, so a change to it shows up here. Under one run user (hosted), every caller is this user's. Here the
  // proxy is told it runs as another user, so this test's own socket reads as another user's.
  const server = await serverFor(t);
  await connected(t, server.port);
  const { inode, ends } = await server.next(1);
  const asRunUser = await peerOf({ socket: inode, ...ends }, [], uid + 1, uid);
  assert.deepEqual([asRunUser.ok, asRunUser.step, asRunUser.holders], [true, 'other-user', []], "the session's run user: its open files can't be read from here");
  const asStranger = await peerOf({ socket: inode, ...ends }, [], uid + 1);
  assert.deepEqual([asStranger.ok, asStranger.step, asStranger.uid], [false, 'wrong-user', uid], 'a user that is neither the host nor the run user');
});

/** Whether this host lets a test lay an empty /proc over its own in a user and mount namespace of its own. */
const procHidable = (() => {
  try {
    execFileSync('unshare', ['-Urm', 'sh', '-c', 'mount -t tmpfs none /proc'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

test("on Linux, a host whose /proc can't be read: under enforce (the default) the proxy refuses to start, naming the switch; log-only starts, says once that the check is off, and admits on the key; off starts and says nothing", { skip: skip || (procHidable ? false : 'needs unshare -Urm (a user and mount namespace)') }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agentrun-peer-noproc-'));
  try {
    const script = join(dir, 'start.mjs');
    writeFileSync(script, `
const { startModelProxy, PROC_UNREADABLE } = await import(${JSON.stringify(import.meta.resolve('@parcha/agentrun-kernel/host'))});
const KEY = 'fake-test-key';
const policy = { id: 'test', routes: [{ method: 'POST', path: '/v1/test' }], keyOf: (h) => String(h.authorization ?? '').replace(/^Bearer /, ''), authHeaders: () => ({}), apply: (b) => b, usageOf: () => undefined };
const out = {};
for (const [name, peers] of [['enforce', { mode: 'enforce' }], ['log', { mode: 'log' }], ['off', { mode: 'off' }], ['none', undefined]]) {
  const logs = [];
  let sent = 0;
  const base = { policy, model: 'm', origin: 'https://provider.invalid', credential: () => 'fake', price: () => 0, log: (m) => logs.push(m), hooks: { beforeRequest: async () => ({}), afterRequest: async () => {} }, fetch: async () => { sent += 1; return Response.json({}); } };
  try {
    const p = await startModelProxy({ ...base, ...(peers ? { peers } : {}) }, KEY);
    const statuses = [];
    for (let i = 0; i < 2; i += 1) statuses.push((await fetch(p.url + '/v1/test', { method: 'POST', headers: { authorization: 'Bearer ' + KEY, 'content-type': 'application/json' }, body: '{}' })).status);
    await p.close();
    out[name] = { started: true, statuses, sent, off: logs.filter((m) => m.includes('peer check off')).length };
  } catch (error) {
    out[name] = { started: false, refused: error.message === PROC_UNREADABLE };
  }
}
process.stdout.write(JSON.stringify(out));
`);
    const out = JSON.parse(execFileSync('unshare', ['-Urm', 'sh', '-c', 'mount -t tmpfs none /proc && exec "$0" "$1"', process.execPath, script], { encoding: 'utf8' }));
    assert.deepEqual(out.enforce, { started: false, refused: true }, 'enforce: refuses to start');
    assert.deepEqual(out.log, { started: true, statuses: [200, 200], sent: 2, off: 1 }, 'log-only: starts, says once the check is off, and admits on the key');
    assert.deepEqual(out.off, { started: true, statuses: [200, 200], sent: 2, off: 0 }, 'off: as without peers');
    assert.deepEqual(out.none, { started: true, statuses: [200, 200], sent: 2, off: 0 }, 'without peers: as before');
    assert.match(host.PROC_UNREADABLE, /AGENTRUN_MODEL_PROXY_PEER_CHECK=log or off/, 'the refusal names the switch that runs it anyway');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the check enforces by default; the host's switch asks for log only or off by the exact word, and nothing else", () => {
  assert.equal(PEER_CHECK_ENV, 'AGENTRUN_MODEL_PROXY_PEER_CHECK', 'the name a deployment sets');
  assert.equal(peerModeOf({}), 'enforce', 'no switch: enforced');
  assert.equal(peerModeOf({ [PEER_CHECK_ENV]: '' }), 'enforce', 'an empty switch: enforced');
  assert.equal(peerModeOf({ [PEER_CHECK_ENV]: 'enforce' }), 'enforce');
  assert.equal(peerModeOf({ [PEER_CHECK_ENV]: 'log' }), 'log', 'log only, asked for');
  assert.equal(peerModeOf({ [PEER_CHECK_ENV]: 'off' }), 'off', 'off, asked for');
  assert.equal(peerModeOf({ [PEER_CHECK_ENV]: 'LOG' }), 'enforce', 'a misspelt opt-out still refuses');
  assert.equal(peerModeOf({ [PEER_CHECK_ENV]: 'false' }), 'enforce', 'only the exact words opt out');
});

test("log-only admits every connection enforce refuses, and logs exactly those as would_refuse, without a key; off admits them all and logs nothing", { skip: skipPy }, async (t) => {
  const seen = {};
  for (const mode of ['enforce', 'log', 'off']) {
    const { p, port, sent, logs, peerLines } = await proxyFor(t, { mode });
    const harness = proc(t);
    p.admitProcess(harness.pid);
    const outsider = await connected(t, port);
    await harness.run(`connect ${port}`);
    const statuses = [await status(harness), await status(outsider), (await caller(p.url, KEY, 1).go())];
    seen[mode] = { statuses, sent: sent.length, lines: peerLines().map(([, d]) => [d.verdict, d.reason, d.holders.length]) };
    noKeyIn(logs);
  }
  assert.deepEqual(seen.enforce.statuses, ['200', '403', '403']);
  assert.deepEqual(seen.log.statuses, ['200', '200', '200'], 'log-only never refuses');
  assert.equal(seen.log.sent, 3);
  assert.deepEqual(seen.enforce.lines.map(([verdict]) => verdict), ['refused', 'refused']);
  assert.deepEqual(seen.log.lines, seen.enforce.lines.map(([, reason, n]) => ['would_refuse', reason, n]), 'it logs what enforce refused, and only that');
  assert.deepEqual(seen.off.statuses, ['200', '200', '200'], 'off never refuses');
  assert.equal(seen.off.sent, 3);
  assert.deepEqual(seen.off.lines, [], 'off checks nothing, so it logs nothing');
});

test("off pins nothing: a process the host admits is not read from /proc, and a pid that never comes is dropped", { skip }, async (t) => {
  const { p } = await proxyFor(t, { mode: 'off' });
  const read = [];
  const original = fsp.readFile;
  t.mock.method(fsp, 'readFile', async (path, ...rest) => {
    if (typeof path === 'string' && /^\/proc\/\d+\//.test(path)) read.push(path);
    return original(path, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  p.admitProcess(process.pid);
  p.admitProcess(Promise.reject(new Error('never started')));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(read, [], 'no process read');
  assert.equal(await caller(p.url, KEY).go(), '200');
});

test("enforce refuses each verdict that read the socket's holders or found none, and admits an unattributed one; log refuses none", () => {
  const read = ['pid-chain', 'no-holder', 'wrong-user', 'inode-not-found'];
  for (const step of read) {
    assert.equal(peerOutcome({ ok: false, step }, 'enforce'), 'refused', step);
    assert.equal(peerOutcome({ ok: false, step }, 'log'), 'would_refuse', step);
  }
  for (const mode of ['enforce', 'log']) {
    assert.equal(peerOutcome({ ok: false, step: 'unreadable-unknown-pid' }, mode), 'unattributed', mode);
    for (const step of ['pinned', 'pinned-unreadable', 'other-user']) assert.equal(peerOutcome({ ok: true, step }, mode), 'admitted', `${mode} ${step}`);
  }
});

test('without peers the key alone admits, as before', { skip }, async (t) => {
  const { p, sent } = await proxyFor(t, { peers: null });
  assert.equal(await caller(p.url, KEY).go(), '200');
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

test('a socket of this process reads as its inode as it is accepted', { skip }, async (t) => {
  const server = await serverFor(t);
  const socket = createConnection({ host: '127.0.0.1', port: server.port });
  t.after(() => socket.destroy());
  const { inode } = await server.next(1);
  assert.match(inode, /^\d+$/);
  assert.equal(socketInodeNow(undefined), undefined);
});

/** The test's policy, refusing every body before it is sent. */
const refusing = { ...policy, apply: () => { throw new host.ProxyRefusal(403, 'refused by the test policy'); } };

test("a refusal of the policy's is told the host (onRefused) only for the session's own request: another process with the key tells nothing", { skip: skipPy }, async (t) => {
  const told = [];
  const { p, port, sent } = await proxyFor(t, { policy: refusing, onRefused: (refusal) => told.push(refusal) });
  const harness = await connected(t, port);
  p.admitProcess(harness.pid);
  const outsider = await connected(t, port);
  assert.equal(await status(outsider), '403');
  assert.deepEqual(told, [], 'an outsider that read the key ends nothing');
  assert.equal(await status(harness), '403');
  assert.deepEqual(told, [{ status: 403, message: 'refused by the test policy', body: {} }], "the session's own request is told, with its body as sent");
  assert.equal(sent.length, 0);
});

test("a side key's refusal tells nothing; with no peer check the session's key is the session's", async (t) => {
  const told = [];
  const { p } = await proxyFor(t, { peers: null, policy: refusing, onRefused: (refusal) => told.push(refusal) });
  const ask = (key, body) => fetch(`${p.url}/v1/test`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body }).then((r) => r.status);
  assert.equal(await ask(p.sideKey('host-check'), '{"a":1}'), 403);
  assert.deepEqual(told, [], "the host's own request");
  assert.equal(await ask(KEY, '{"a":1}'), 403);
  assert.deepEqual(told, [{ status: 403, message: 'refused by the test policy', body: { a: 1 } }]);
});

test("a hook that throws is logged, and the request is refused as before", async (t) => {
  const { p, logs } = await proxyFor(t, { peers: null, policy: refusing, onRefused: () => { throw new Error('host broke'); } });
  const r = await fetch(`${p.url}/v1/test`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` }, body: '{}' });
  assert.equal(r.status, 403);
  assert.match(await r.text(), /refused by the test policy/);
  assert.ok(logs.some((line) => line.includes('onRefused threw')));
});
