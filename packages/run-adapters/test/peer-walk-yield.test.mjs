// The peer check (host/peer.ts) reads the open files of every process of the user with plain system calls. On a host of
// a thousand such processes, each holding dozens of files, one walk takes over a second, and the proxy's host (a terminal
// pane's pty host among them) shares its event loop: the walk must let it run every few milliseconds, never a chunk of
// processes that takes a hundred, and never one process's long list of files at once. Which processes and files it reads,
// and what it decides, stay as they were.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

const linux = (() => {
  try {
    readFileSync('/proc/self/net/tcp', 'utf8');
    return true;
  } catch {
    return false;
  }
})();
const skip = linux ? false : 'reads Linux /proc';

const PEER = new URL('../dist/host/peer.js', import.meta.url).href;

// In a process of its own: /proc as the check lists it holds FAKE more processes of this user, each with FDS open files,
// and one with BIG; reading one of their links costs COST_US, as a busy host's /proc does. The check then runs on a real
// loopback connection this process holds, pinned to itself, while the event loop's delay is measured.
const CHILD = `
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createServer, connect } from 'node:net';
import { monitorEventLoopDelay } from 'node:perf_hooks';
const FAKE = Number(process.env.PEER_FAKE), FDS = Number(process.env.PEER_FDS), BIG = Number(process.env.PEER_BIG), COST_US = Number(process.env.PEER_COST_US);
// Past any pid this kernel gives (pid_max is at most 2^22).
const BASE = 10_000_000;
const fake = (path) => { const m = /^\\/proc\\/(\\d+)(\\/.*)?$/.exec(String(path)); return m && Number(m[1]) >= BASE ? { pid: Number(m[1]), rest: m[2] ?? '' } : undefined; };
const spin = (us) => { const end = process.hrtime.bigint() + BigInt(us * 1000); while (process.hrtime.bigint() < end); };
const STRANGER = process.env.PEER_STRANGER === '1' ? BASE + 1 : undefined, HIDDEN = process.env.PEER_HIDDEN === '1' ? BASE + 2 : undefined;
// THREADS: each fake process has that many threads besides its first, each with its own table of FDS files. PIN_THREADS:
// the pin (this process) has that many more threads, each a COST_US read of its children (the pin's tree, read first).
// SELF_HIDDEN: the pin hides its files, so no holder can be read and the check reads every thread's table too.
const THREADS = Number(process.env.PEER_THREADS || 0), PIN_THREADS = Number(process.env.PEER_PIN_THREADS || 0), SELF_HIDDEN = process.env.PEER_SELF_HIDDEN === '1';
const TID = 20_000_000;
const own = (path) => { const m = /^\\/proc\\/(\\d+)(\\/.*)?$/.exec(String(path)); return m && Number(m[1]) === process.pid ? m[2] ?? '' : undefined; };
const fdsOf = (pid) => Array.from({ length: pid === BASE ? BIG : FDS }, (_, i) => String(i));
const fakePids = () => Array.from({ length: FAKE }, (_, i) => String(BASE + i));
const listed = new Set();
/** Every fd table the check listed, in order, fake or real: what the walk read. */
const order = [];
let clientLink;
const { readdirSync, readlinkSync, statSync, readFileSync } = fs;
fs.readdirSync = (path, ...rest) => {
  if (String(path) === '/proc') return [...readdirSync(path, ...rest), ...fakePids()];
  const f = fake(path);
  { const m = /^\\/proc\\/(\\d+)(\\/task\\/\\d+)?\\/fd$/.exec(String(path)); if (m) { const pid = Number(m[1]); order.push((pid >= BASE ? 'F' + (pid - BASE) : pid === process.pid ? 'self' : 'real') + (m[2] ? ':task' : '')); } }
  const mine = own(path);
  if (mine !== undefined && SELF_HIDDEN && /\\/fd$/.test(mine)) { const e = new Error('EACCES'); e.code = 'EACCES'; throw e; }
  if (mine === '/task' && PIN_THREADS > 0) return [...readdirSync(path, ...rest), ...Array.from({ length: PIN_THREADS }, (_, i) => String(TID + i))];
  if (!f) return readdirSync(path, ...rest);
  if (f.pid === HIDDEN && /\\/fd$/.test(f.rest)) { const e = new Error('EACCES'); e.code = 'EACCES'; throw e; }
  if (f.rest === '/fd') { listed.add(f.pid); return fdsOf(f.pid); }
  if (/^\\/task\\/\\d+\\/fd$/.test(f.rest)) return fdsOf(f.pid);
  if (f.rest === '/task') return [String(f.pid), ...Array.from({ length: THREADS }, (_, i) => String(TID + i))];
  const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e;
};
fs.readlinkSync = (path, ...rest) => {
  const f = fake(path);
  if (!f) return readlinkSync(path, ...rest);
  spin(COST_US);
  return f.pid === STRANGER && /\\/fd\\/0$/.test(f.rest) && clientLink ? clientLink : 'pipe:[' + f.pid + ']';
};
fs.statSync = (path, ...rest) => (fake(path) && fake(path).rest === '' ? { uid: process.getuid() } : statSync(path, ...rest));
fs.readFileSync = (path, ...rest) => {
  const mine = own(path);
  if (mine !== undefined && /^\\/task\\/(\\d+)\\/children$/.test(mine) && Number(mine.split('/')[2]) >= TID) { spin(COST_US); return ''; }
  const f = fake(path);
  if (!f) return readFileSync(path, ...rest);
  // A live process: its stat, as /proc writes it (field 22, its start time, fixed).
  if (f.rest === '/stat') return statText(f.pid);
  const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e;
};
const statText = (pid) => pid + ' (fake) S 1 ' + Array.from({ length: 17 }, () => '0').join(' ') + ' 12345 0 0';
const readdirAsync = fsp.readdir;
fsp.readdir = async (path, ...rest) => {
  if (String(path) === '/proc') return [...(await readdirAsync(path, ...rest)), ...fakePids()];
  return readdirAsync(path, ...rest);
};
const readFileAsync = fsp.readFile;
fsp.readFile = async (path, ...rest) => {
  const f = fake(path);
  if (!f) return readFileAsync(path, ...rest);
  if (f.rest === '/stat') return statText(f.pid);
  const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e;
};
syncBuiltinESMExports();
const { peerOf, pinOf, socketInodeNow } = await import(${JSON.stringify(PEER)});
let accepted;
const server = createServer((socket) => {
  accepted = { inode: socketInodeNow(socket), proxy: { address: socket.localAddress, port: socket.localPort }, client: { address: socket.remoteAddress, port: socket.remotePort } };
  socket.on('error', () => {});
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const client = connect(server.address().port, '127.0.0.1');
client.on('error', () => {});
for (let i = 0; i < 400 && accepted === undefined; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
// The client's own socket, as /proc names it: the stranger holds it too.
clientLink = readlinkSync('/proc/self/fd/' + client._handle.fd);
const delay = monitorEventLoopDelay({ resolution: 1 });
// What the loop is held for between two of its turns, in this thread's CPU time: the work done without letting anything
// else run. A loaded host's scheduler can stretch any stretch of work in wall time (the delay above), never in CPU time.
const cpu = () => { const u = process.threadCpuUsage(); return (u.user + u.system) / 1000; };
let lastCpu = cpu(), mostCpuMs = 0;
const turns = setInterval(() => { const now = cpu(); mostCpuMs = Math.max(mostCpuMs, now - lastCpu); lastCpu = now; }, 1);
delay.enable();
const started = performance.now();
const verdict = await peerOf({ socket: accepted.inode, proxy: accepted.proxy, client: accepted.client }, [await pinOf(process.pid)], process.getuid());
const ms = performance.now() - started;
// The last stretch, from the timer's last turn to the walk's end, counts too: a long last slice must not escape.
mostCpuMs = Math.max(mostCpuMs, cpu() - lastCpu);
delay.disable();
clearInterval(turns);
client.destroy();
server.close();
const name = (pid) => (pid >= BASE ? 'F' + (pid - BASE) : pid === process.pid ? 'self' : 'real');
// The verdict with each pid named as the walk saw it (a fake by its place, this process as self), for comparing runs.
const { holders, unknown, childChecks, inode: _i, uid: _u, ...fields } = verdict;
const same = { ...fields, holders: holders.map((h) => name(h.pid)), unknown: unknown.map((h) => name(h.pid)), childChecks: (childChecks ?? []).length };
process.stdout.write(JSON.stringify({ self: process.pid, step: verdict.step, holders: holders.map((h) => h.pid), listed: listed.size, same, order: order.filter((o) => !o.startsWith('real')), maxBlockMs: delay.max / 1e6, p99BlockMs: delay.percentile(99) / 1e6, mostCpuMs, walkMs: ms }));
process.exit(0);
`;

/** The check run in a process of its own over `fake` more processes of `fds` files each, one with `big`. */
function walked({ fake, fds, big, costUs, stranger = false, hidden = false, threads = 0, pinThreads = 0, selfHidden = false }) {
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', CHILD], {
    encoding: 'utf8',
    timeout: 120_000,
    env: { ...process.env, PEER_FAKE: String(fake), PEER_FDS: String(fds), PEER_BIG: String(big), PEER_COST_US: String(costUs), PEER_STRANGER: stranger ? '1' : '', PEER_HIDDEN: hidden ? '1' : '', PEER_THREADS: String(threads), PEER_PIN_THREADS: String(pinThreads), PEER_SELF_HIDDEN: selfHidden ? '1' : '' },
  });
  assert.equal(out.status, 0, out.stderr);
  return JSON.parse(out.stdout);
}

/** How long the walk may hold the event loop, in CPU time between two of its turns: a slice of reads (SCAN_SLICE_MS) and
 *  the one read that ends it, with room for the timer's own turn. Before, it held the loop for a chunk of 32 processes at a
 *  time, and for the whole of one process's 4,000 files: 100 ms of reads and more. Wall time (the loop's delay) is shown
 *  beside it; on a loaded host the scheduler stretches it for any process, so it is not what this asserts. */
const MOST_HOLD_MS = 15;

test("a walk of 1,200 processes of 60 files each (1.8 s of reads), one of them holding 4,000 files, lets the event loop run every few milliseconds; it reads every one of them and admits the pin as before", { skip }, (t) => {
  const result = walked({ fake: 1_200, fds: 60, big: 4_000, costUs: 25 });
  t.diagnostic(`walk ${result.walkMs.toFixed(0)} ms; the loop held at most ${result.mostCpuMs.toFixed(1)} ms of CPU between turns; its delay in wall time p99 ${result.p99BlockMs.toFixed(1)} ms, longest ${result.maxBlockMs.toFixed(1)} ms`);
  assert.equal(result.step, 'pinned', 'the connection is the pin\'s own');
  assert.deepEqual(result.holders, [result.self]);
  assert.equal(result.listed, 1_200, 'every process read, the one of 4,000 files among them');
  assert.ok(result.mostCpuMs < MOST_HOLD_MS, `the event loop was held for ${result.mostCpuMs.toFixed(1)} ms of CPU between two turns (under ${MOST_HOLD_MS})`);
});

test("a pin that hides its files, on a host whose processes have 100 threads each and the pin 2,000: the walk reads every thread's table, short ones too, and lets the event loop run between them", { skip }, (t) => {
  const result = walked({ fake: 60, fds: 8, big: 8, costUs: 25, threads: 100, pinThreads: 2_000, selfHidden: true });
  t.diagnostic(`walk ${result.walkMs.toFixed(0)} ms, ${result.order.length} tables; the loop held at most ${result.mostCpuMs.toFixed(1)} ms of CPU between turns; its delay in wall time p99 ${result.p99BlockMs.toFixed(1)} ms, longest ${result.maxBlockMs.toFixed(1)} ms`);
  assert.equal(result.order.filter((o) => /^F\d+:task$/.test(o)).length, 60 * 100, "every fake thread's table read in the thread pass");
  assert.ok(result.mostCpuMs < MOST_HOLD_MS, `the event loop was held for ${result.mostCpuMs.toFixed(1)} ms of CPU between two turns (under ${MOST_HOLD_MS})`);
});

// What the walk decides and what it reads, on synthetic hosts that take each of the check's paths: the verdict's fields
// (its step, its holders and those it could not read, by their place on the host, its rescans) and the order it lists
// every fd table, its own and its threads'. PEER_WALK_DUMP=1 prints each as one JSON line, to compare one build's walk
// with another's on the same hosts.
const HOSTS = {
  'the pin alone holds it': { fake: 300, fds: 20, big: 500, costUs: 0 },
  'a stranger holds it too': { fake: 300, fds: 20, big: 500, costUs: 0, stranger: true },
  'another process hides its files': { fake: 300, fds: 20, big: 500, costUs: 0, hidden: true },
};
const EXPECTED = {
  'the pin alone holds it': { ok: true, step: 'pinned', holders: ['self'], unknown: [], childChecks: 0 },
  'a stranger holds it too': { ok: false, step: 'pid-chain', holders: ['self', 'F1'], unknown: [], childChecks: 0 },
  'another process hides its files': { ok: true, step: 'pinned', holders: ['self'], unknown: [], childChecks: 0 },
};

test("on synthetic hosts that take each path of the check, the walk decides as before and reads every fd table, in the same order: the pin's own first, then every process of the user", { skip }, (t) => {
  for (const [what, host] of Object.entries(HOSTS)) {
    const { same, order } = walked(host);
    if (process.env.PEER_WALK_DUMP === '1') console.log(JSON.stringify({ what, same, order }));
    assert.deepEqual(same, EXPECTED[what], what);
    assert.equal(order[0], 'self', `${what}: the pin's own table first`);
    assert.equal(new Set(order.filter((o) => /^F\d+$/.test(o))).size, host.fake, `${what}: every process's table, the one that hides its files tried too`);
    t.diagnostic(`${what}: ${order.length} tables listed`);
  }
});
