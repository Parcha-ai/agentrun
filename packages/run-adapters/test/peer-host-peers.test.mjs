// The peer check and the processes a host's launcher started beside it (peer.ts launcherPeers, trustHostPeers), on a
// fake /proc shaped as the image's: tini (1) starts the launcher, docker/start.sh (11), which starts the server in a
// subshell of its own (28, then node 34) and, once the server answers, the runner the same way (168, then node: this
// process). The server and its subshell are non-dumpable, as the image's node and sh are, so their open files can't be
// read; so is the session's pin (an agy binary its user can't read). Without the launcher naming them, the server and
// its subshell are processes of the user that hide their files and could be the caller.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { endianness } from 'node:os';
import { test } from 'node:test';
import { launcherPeers, peerOf, trustHostPeers } from '../dist/host/peer.js';

const UID = 1000;
const LAUNCHER = 11;
const SERVER_SUB = 28;
const SERVER = 34;
const RUNNER_SUB = 168;
const PIN = { pid: 500, start: '60' };
const connection = {
  socket: '91',
  proxy: { address: '127.0.0.1', port: 4000 },
  client: { address: '127.0.0.1', port: 5000 },
};
const loopback = endianness() === 'LE' ? '0100007F' : '7F000001';
const tcp = `header
0: ${loopback}:0FA0 ${loopback}:1388 01 0 0 0 ${UID} 0 91
1: ${loopback}:1388 ${loopback}:0FA0 01 0 0 0 ${UID} 0 92
`;

/** The image's processes: pid → its parent, its start time and whether it hides its files. */
function image() {
  return new Map([
    [1, { ppid: 0, start: '10', hidden: true }],
    [LAUNCHER, { ppid: 1, start: '20', hidden: true }],
    [SERVER_SUB, { ppid: LAUNCHER, start: '30', hidden: true }],
    [SERVER, { ppid: SERVER_SUB, start: '30', hidden: true }],
    [RUNNER_SUB, { ppid: LAUNCHER, start: '50', hidden: true }],
    [process.pid, { ppid: RUNNER_SUB, start: '50', hidden: false }],
    [PIN.pid, { ppid: process.pid, start: PIN.start, hidden: true }],
  ]);
}

function missing(code = 'ENOENT') {
  throw Object.assign(new Error(code), { code });
}

/** Serves `procs` as /proc for this test (and the client's socket as the one row the proxy's own matches). */
function fakeProc(t, procs) {
  const entry = (path) => {
    const [, , pid, what, ...rest] = path.split('/');
    return { proc: pid === 'self' ? procs.get(process.pid) : procs.get(Number(pid)), pid, what, rest };
  };
  function contents(path) {
    if (path === '/proc/self/net/tcp') return tcp;
    if (path === '/proc/self/net/tcp6') return 'header\n';
    const { proc, pid, what } = entry(path);
    if (!proc) return missing();
    if (what === 'stat') {
      const fields = Array(50).fill('0');
      fields[0] = 'S';
      fields[1] = String(proc.ppid);
      fields[19] = proc.start;
      return `${pid} (fixture) ${fields.join(' ')}\n`;
    }
    if (what === 'status') return `Name:\tfixture\nUid:\t${UID}\t${UID}\t${UID}\t${UID}\n`;
    if (what === 'comm') return 'fixture\n';
    return missing();
  }
  function intercept(module, method, read) {
    const original = module[method];
    t.mock.method(module, method, (path, ...rest) => typeof path === 'string' && path.startsWith('/proc')
      ? read(path) : original(path, ...rest));
  }
  const listed = () => [...procs.keys()].map(String);
  intercept(fsp, 'readFile', async (path) => contents(path));
  intercept(fs, 'readFileSync', contents);
  intercept(fsp, 'readdir', async (path) => (path === '/proc' ? listed() : missing()));
  intercept(fs, 'readdirSync', (path) => {
    if (path === '/proc') return listed();
    const { proc, what, rest } = entry(path);
    if (!proc) return missing();
    if (what === 'fd' && rest.length === 0) return proc.hidden ? missing('EACCES') : [];
    return missing();
  });
  intercept(fs, 'readlinkSync', () => missing());
  intercept(fsp, 'readlink', async () => missing());
  // A process that hides its files shows /proc/<pid> as root's; its status still names its user.
  intercept(fs, 'statSync', (path) => {
    const { proc } = entry(path);
    if (!proc) return missing();
    return { uid: proc.hidden ? 0 : UID };
  });
  syncBuiltinESMExports();
  t.after(() => {
    trustHostPeers([]);
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

const unknownOf = (verdict) => verdict.unknown.map((pin) => pin.pid).sort((a, b) => a - b);

test("the server and its subshell hide their files and nobody named them: the agy pane's line, both unknown", async (t) => {
  fakeProc(t, image());
  const verdict = await peerOf(connection, [PIN], UID);
  assert.deepEqual([verdict.ok, verdict.step, unknownOf(verdict)], [false, 'unreadable-unknown-pid', [SERVER_SUB, SERVER]]);
  assert.deepEqual(verdict.host.map((pin) => pin.pid), [process.pid, RUNNER_SUB, LAUNCHER, 1], 'this process and its parents alone');
});

test('named by the launcher and pinned at the start: the pin that hides its own files is admitted', async (t) => {
  fakeProc(t, image());
  const taken = await launcherPeers([SERVER_SUB, SERVER]);
  assert.deepEqual(taken, { pins: [{ pid: SERVER_SUB, start: '30' }, { pid: SERVER, start: '30' }] });
  trustHostPeers(taken.pins);
  const verdict = await peerOf(connection, [PIN], UID);
  assert.deepEqual([verdict.ok, verdict.step, verdict.unknown], [true, 'pinned-unreadable', []]);
});

test('another branch the launcher started, hiding its files and not named, is still unknown', async (t) => {
  const procs = image();
  procs.set(40, { ppid: LAUNCHER, start: '31', hidden: true });
  procs.set(41, { ppid: 40, start: '31', hidden: true });
  fakeProc(t, procs);
  trustHostPeers((await launcherPeers([SERVER_SUB, SERVER])).pins);
  const verdict = await peerOf(connection, [PIN], UID);
  assert.deepEqual([verdict.ok, verdict.step, unknownOf(verdict)], [false, 'unreadable-unknown-pid', [40, 41]]);
  // The line names the host it let hide: its own chain, then the two the launcher named.
  assert.deepEqual(verdict.host.map((pin) => pin.pid), [process.pid, RUNNER_SUB, LAUNCHER, 1, SERVER_SUB, SERVER]);
});

test('a named pid that a later process took is unknown: it is matched by its start time at every verdict', async (t) => {
  const procs = image();
  fakeProc(t, procs);
  trustHostPeers((await launcherPeers([SERVER_SUB, SERVER])).pins);
  assert.equal((await peerOf(connection, [PIN], UID)).step, 'pinned-unreadable');
  procs.set(SERVER, { ...procs.get(SERVER), start: '99' });
  const verdict = await peerOf(connection, [PIN], UID);
  assert.deepEqual([verdict.ok, verdict.step, verdict.unknown], [false, 'unreadable-unknown-pid', [{ pid: SERVER, start: '99' }]]);
});

test('the launcher can name only branches it started before this process: anything else is refused, and nothing is pinned', async (t) => {
  const procs = image();
  // Started after this process, in a branch of the launcher's: no process a session starts can be named.
  procs.set(600, { ppid: LAUNCHER, start: '70', hidden: true });
  // Started before this process, but under the session's pin: not a branch of the launcher's.
  procs.set(700, { ppid: PIN.pid, start: '40', hidden: true });
  // Started before it under tini, not under the launcher.
  procs.set(800, { ppid: 1, start: '15', hidden: true });
  fakeProc(t, procs);
  const refused = async (pids, words) => {
    const result = await launcherPeers(pids);
    assert.ok('refused' in result, `${JSON.stringify(pids)} is refused`);
    assert.match(result.refused, words);
  };
  await refused([SERVER_SUB, SERVER, 600], /600 started after this process/);
  await refused([700], /700 is not a branch the launcher started/);
  await refused([800], /800 is not a branch the launcher started/);
  await refused([SERVER], /34 is not a branch the launcher started/, 'the server without the subshell between it and the launcher');
  await refused([SERVER_SUB, process.pid], /own chain/);
  await refused([LAUNCHER], /own chain/);
  await refused([SERVER_SUB, 9999], /9999 can't be read/);
  await refused([SERVER_SUB, SERVER_SUB], /named twice/);
  await refused([], /0 pids/);
  await refused([1], /not a process's/);
  await refused(Array.from({ length: 9 }, (_, at) => 900 + at), /9 pids/);
});
