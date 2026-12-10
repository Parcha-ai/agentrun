// The peer check (host/peer.ts) finds who holds the client's socket by reading the open files of every process of the
// user, one after another. On a host of thousands of processes that walk takes hundreds of milliseconds, and a process
// read late in it may have let go of the socket by then. A pin's own processes are the ones that hold a copy of its
// socket (a child holds every descriptor of its parent's from fork), so they are read before any other.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const linux = (() => {
  try {
    readFileSync('/proc/self/net/tcp', 'utf8');
    return true;
  } catch {
    return false;
  }
})();
const python = (() => {
  try {
    return /^Python 3\.(9|1\d)\b/.test(execFileSync('python3', ['--version'], { encoding: 'utf8' }));
  } catch {
    return false;
  }
})();
const skip = !linux ? 'reads Linux /proc' : python ? false : 'needs python3 3.9+ (prctl)';

const PROC = fileURLToPath(new URL('./fixtures/peer-proc.py', import.meta.url));
const PEER = new URL('../dist/host/peer.js', import.meta.url).href;

// In a process of its own: every /proc/<pid>/fd the check lists is recorded in order, then the check runs on a connection
// of fixtures/peer-proc.py (the pin) whose child has exec'd into another program and keeps the socket. PEER_CHILD says
// how: \`keep keep\` (exec-keep keep: sleep, exec'd in place, keeps it and forks nothing) or \`let-go <ms>\`
// (exec-keep-cloexec: python holds it for <ms>, close-on-exec, then lets go). PEER_STALL_MS: the walk stops that long
// when it lists this process's open files, as a walk of thousands of processes takes that long on a busy host.
const CHILD = `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
const listed = [];
const stall = Number(process.env.PEER_STALL_MS ?? 0);
const readdirSync = fs.readdirSync;
fs.readdirSync = (path, ...rest) => {
  const fd = /^\\/proc\\/(\\d+)\\/fd$/.exec(String(path));
  if (fd) listed.push(Number(fd[1]));
  if (fd && Number(fd[1]) === process.pid && stall > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, stall);
  return readdirSync(path, ...rest);
};
syncBuiltinESMExports();
const { peerOf, pinOf, socketInodeNow } = await import(${JSON.stringify(PEER)});
let accepted;
const server = createServer((socket) => {
  accepted = { inode: socketInodeNow(socket), proxy: { address: socket.localAddress, port: socket.localPort }, client: { address: socket.remoteAddress, port: socket.remotePort } };
  socket.on('error', () => {});
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
// In a process group of its own, ended whole on the way out.
const pin = spawn('python3', [${JSON.stringify(PROC)}], { stdio: ['pipe', 'pipe', 'inherit'], detached: true });
process.on('exit', () => { try { process.kill(-pin.pid, 'SIGKILL'); } catch {} });
pin.stdout.setEncoding('utf8');
let out = '';
const line = (command) => new Promise((resolve) => {
  const take = () => { const at = out.indexOf('\\n'); if (at < 0) return false; const l = out.slice(0, at); out = out.slice(at + 1); resolve(l); return true; };
  const on = (chunk) => { out += chunk; if (take()) pin.stdout.off('data', on); };
  pin.stdout.on('data', on);
  pin.stdin.write(command + '\\n');
});
await line('connect ' + server.address().port);
const [how, ms] = process.env.PEER_CHILD.split(' ');
const child = Number((await line((how === 'keep' ? 'exec-keep ' : 'exec-keep-cloexec ') + ms)).split(' ')[1]);
// The child has exec'd (keep: its program is the shell's) and holds the socket (let-go: marked close-on-exec again).
const ready = () => {
  try {
    if (how === 'keep') return fs.readlinkSync('/proc/' + child + '/exe') !== fs.readlinkSync('/proc/' + pin.pid + '/exe');
    return (Number.parseInt(/^flags:\\s+([0-7]+)$/m.exec(fs.readFileSync('/proc/' + child + '/fdinfo/9', 'utf8'))[1], 8) & 0o2000000) !== 0;
  } catch {
    return false;
  }
};
for (let i = 0; i < 1000 && (accepted === undefined || !ready()); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
listed.length = 0;
const verdict = await peerOf({ socket: accepted.inode, proxy: accepted.proxy, client: accepted.client }, [await pinOf(pin.pid)], process.getuid());
const holdsAfter = fs.readdirSync('/proc/' + child + '/fd').includes('9');
server.close();
process.stdout.write(JSON.stringify({ pin: pin.pid, child, self: process.pid, listed, step: verdict.step, holders: verdict.holders.map((h) => h.pid), rescans: verdict.rescans, holdsAfter }));
process.exit(0);
`;

/** The check run in a process of its own, as CHILD says. */
function checked(child, stall = 0) {
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', CHILD], {
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, PEER_CHILD: child, PEER_STALL_MS: String(stall) },
  });
  assert.equal(out.status, 0, out.stderr);
  return JSON.parse(out.stdout);
}

test("the check reads the pin's own processes before any other process of the user", { skip }, () => {
  // One process keeps the socket: exec-keep <ms> runs a shell that forks its sleep, and a walk that reads that fork
  // before it closes its copy finds a third holder.
  const { pin, child, self, listed, step, holders } = checked('keep keep');
  assert.equal(step, 'pid-chain', "the child that kept the socket across exec is no pin: refused");
  assert.deepEqual([...holders].sort(), [pin, child].sort(), 'both holders read');
  const at = (pid) => listed.indexOf(pid);
  assert.ok(at(pin) >= 0 && at(child) >= 0 && at(self) >= 0, `the pin, its child and this process each read (${listed.length} listed)`);
  assert.ok(at(pin) < at(self), `the pin read before this process, which is none of its (${at(pin)} vs ${at(self)})`);
  assert.ok(at(child) < at(self), `the pin's child read before this process, which is none of its (${at(child)} vs ${at(self)})`);
});

test("a pin's child read holding the socket it kept across exec is refused, though it lets go of it before the walk of every process is over", { skip }, () => {
  // The child lets go 1.5 s after it starts; the walk stops 3 s when it reaches this process, after the pin's own.
  const { pin, child, step, holders, rescans, holdsAfter } = checked('let-go 1500', 3000);
  assert.equal(holdsAfter, false, 'the child had let go of the socket by the end of the check');
  assert.equal(step, 'pid-chain', "read holding it, past its exec: it kept the socket, and is no pin");
  assert.deepEqual([...holders].sort(), [pin, child].sort());
  assert.equal(rescans, undefined, 'refused with no wait');
});
