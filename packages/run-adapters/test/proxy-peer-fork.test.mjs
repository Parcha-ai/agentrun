import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { endianness } from 'node:os';
import { test } from 'node:test';
import { peerOf } from '../dist/host/peer.js';
import { startModelProxy } from '../dist/host/proxy.js';

const UID = 1000;
const PIN = { pid: 101, start: '100' };
const CHILD = 102;
const LEGACY_CHILD = 103;
const THIRD = CHILD + 101;
const LINK = 'socket:[92]';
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

function missing(code = 'ENOENT') {
  throw Object.assign(new Error(code), { code });
}

// Each read of the process directory starts a scan.
async function checked(t, name) {
  // -root: the reader is privileged. Once a process's first thread is on its way out, its own table opens for such a
  // reader, and is empty, where another reader is refused.
  const root = name.endsWith('-root');
  const scenario = name.replace(/-root$/, '');
  let scans = 0;
  // close-after-link: the child closes the socket in a microtask queued by the very read that finds it, before anything
  // that waits on a promise could judge it.
  let closed = false;
  let scheduled = false;
  const closeAfterLink = scenario === 'close-after-link';
  const mixed = scenario === 'mixed';
  // clearing: on the first scan the child is in the middle of its exec and the kernel has cleared the close-on-exec mark
  // of its copy on its way to closing it; the pin's copy at the same number is close-on-exec. clearing-kept: the pin's
  // copy is not close-on-exec either, so the child's survives its exec.
  const clearing = () => (scenario === 'clearing' || scenario === 'clearing-kept') && scans === 1;
  const inExec = () => (scenario === 'exec-window' && scans === 2) || clearing();
  const released = () => (closeAfterLink && closed) || ((scenario === 'release' || mixed || scenario === 'clearing') && scans > 1) || (scenario === 'exec-window' && scans > 2) || (ending && scans > 1);
  const changed = () => scenario === 'first-gone' || closeAfterLink || scenario === 'changed' || inExec() || released() || left;
  const restarted = () => scenario === 'restarted' || (scenario === 'restart-on-rescan' && scans > 1);
  // hidden: the pin and the child both hide their files (not dumpable). hidden-host: so do they, and the child is this
  // process's parent, the host.
  const hidden = ['hidden', 'hidden-host', 'hidden-thread', 'hidden-own-table'].includes(scenario);
  // hides: beside a second thread that holds nothing, a third one of the child can't be read. It lives on, but in
  // 'ending-first-two', where it is on its way out. In 'hidden-thread' the pin hides its files and the child's first thread
  // has ended; in 'hidden-own-table' the pin hides its files and the child's own table reads, without the socket.
  const hides = ['ending-hides', 'ending-first-two', 'hidden-thread', 'hidden-own-table'].includes(scenario);
  // ending: the walk reads the child holding the socket, still the pin's program; by the next look it runs another one and
  // its files can't be read. In 'ending' it is on its way out: its state is not yet a zombie's, its flags say it exits. In
  // 'ending-thread' another thread of it lives on and holds the socket; in 'ending-first' that one holds nothing; in
  // 'ending-together' it is on its way out too. In 'hiding' it lives on and hides its files. In 'ending-unrelated' it is
  // on its way out and no child of the pin. In 'ending-kept' its copy of the socket was not close-on-exec.
  const ending = ['ending', 'ending-kept', 'ending-thread', 'ending-first', 'ending-together', 'ending-unrelated', 'ending-hides', 'ending-first-two', 'hiding'].includes(scenario);
  // first-gone: the child, which runs another program, has had its first thread end before the first look, and its other
  // one holds the socket. first-gone-pin: the pin has, and there is no child.
  const gone = scenario === 'first-gone' ? CHILD : scenario === 'first-gone-pin' ? PIN.pid : undefined;
  const threaded = hides || scenario === 'first-gone' || ['ending-thread', 'ending-first', 'ending-together'].includes(scenario);
  let walked = false;
  let left = false;
  function owns(pid) {
    if (pid === PIN.pid) return true;
    if (pid === LEGACY_CHILD) return mixed && scans <= 6;
    return pid === CHILD && !released();
  }
  function intercept(module, method, read) {
    const original = module[method];
    t.mock.method(module, method, (path, ...rest) => typeof path === 'string' && path.startsWith('/proc')
      ? read(path) : original(path, ...rest));
  }
  function contents(path) {
    if (path === '/proc/self/net/tcp') return tcp;
    if (path === '/proc/self/net/tcp6') return 'header\n';
    const [, , pid, entry, tid] = path.split('/');
    const child = Number(pid) === CHILD;
    // The child's other threads: the second one on its way out only in 'ending-together', the third in 'ending-first-two'.
    if (entry === 'task') return `${tid} (fixture (cli)) S ${Array(5).fill('0').join(' ')} ${scenario === (Number(tid) === THIRD ? 'ending-first-two' : 'ending-together') ? 0x4 : 0} ${Array(40).fill('0').join(' ')}\n`;
    if (entry === 'stat') {
      const fields = Array(50).fill('0');
      fields[0] = 'S';
      fields[1] = scenario === 'hidden-host' && Number(pid) === process.pid ? CHILD
        : Number(pid) !== PIN.pid && !['unrelated', 'ending-unrelated'].includes(scenario) ? PIN.pid : 1;
      fields[19] = child ? 200 : PIN.start;
      fields[9 - 3] = child && (left || scenario === 'hidden-thread') && scenario !== 'hiding' ? String(0x400000 | 0x4) : String(0x400000);
      if (Number(pid) === gone) fields[9 - 3] = String(0x400000 | 0x4);
      fields[20 - 3] = Number(pid) === gone ? '2' : child && threaded ? (hides ? '3' : '2') : '1';
      for (const field of [26, 27, 28, 48, 49, 50, 51]) {
        fields[field - 3] = child && scenario === 'unreadable-layout' ? '0' : 10000 + field;
      }
      if (child && restarted()) fields[28 - 3] = '10100';
      return `${pid} (fixture (cli)) ${fields.join(' ')}\n`;
    }
    if (entry === 'comm') return child && changed() ? 'fixture-tool\n' : 'fixture-cli\n';
    if (entry === 'cmdline') {
      if (child && inExec()) return '';
      if (child && !restarted()) return 'fixture child\0';
      return scenario === 'restarted' && child ? 'fixture restarted\0' : 'fixture parent\0';
    }
    if (entry === 'fdinfo') {
      const marked = child ? !clearing() && scenario !== 'ending-kept' : scenario !== 'clearing-kept';
      return marked ? 'flags:\t02000002\n' : 'flags:\t02\n';
    }
    return missing();
  }
  function executable(pid) {
    if (pid === CHILD && scenario === 'unreadable') return missing('EACCES');
    return pid === CHILD && changed() ? '/fixture/tool' : '/fixture/cli';
  }
  intercept(fsp, 'readFile', async (path) => {
    // The first look at the child after the walk that read it.
    if (ending && walked && path === `/proc/${CHILD}/stat`) left = true;
    return contents(path);
  });
  intercept(fs, 'readFileSync', contents);
  // The walk lists /proc off the event loop (fs/promises); either listing starts a scan.
  function listed() {
    scans++;
    const pids = scenario === 'first-gone-pin' ? [PIN.pid] : mixed ? [PIN.pid, CHILD, LEGACY_CHILD] : [PIN.pid, CHILD];
    return pids.map(String);
  }
  intercept(fsp, 'readdir', async (path) => (path === '/proc' ? listed() : missing()));
  intercept(fs, 'readdirSync', (path) => {
    if (path === '/proc') return listed();
    if (gone && path === `/proc/${gone}/task`) return [String(gone), String(gone + 100)];
    if (gone && path === `/proc/${gone}/fd`) return root ? [] : missing('EACCES');
    if (gone && path === `/proc/${gone}/task/${gone + 100}/fd`) return ['8'];
    if (path === `/proc/${CHILD}/task` && threaded) return [String(CHILD), String(CHILD + 100), ...(hides ? [String(THIRD)] : [])];
    if (path.startsWith(`/proc/${CHILD}/task/`)) return scenario === 'ending-thread' ? ['8'] : scenario === 'ending-first' || (hides && !path.startsWith(`/proc/${CHILD}/task/${THIRD}/`)) ? [] : missing('EACCES');
    if (path.endsWith('/fd')) {
      if (scenario === 'hidden-own-table' && path === `/proc/${CHILD}/fd`) return [];
      if (hidden || (left && scans === 1 && path === `/proc/${CHILD}/fd`)) {
        return root && left && scenario !== 'hiding' ? [] : missing('EACCES');
      }
      return owns(Number(path.split('/')[2])) ? ['8'] : [];
    }
    return missing();
  });
  intercept(fs, 'readlinkSync', (path) => {
    const [, , pid, entry, fd] = path.split('/');
    if (entry === 'exe') return executable(Number(pid));
    if (entry === 'ns') return 'user:[fixture]';
    if (entry === 'task' && Number(pid) === gone) return LINK;
    if (entry === 'task' && Number(pid) === CHILD && scenario === 'ending-thread') return LINK;
    if (entry === 'fd' && fd === '8' && owns(Number(pid))) {
      if (closeAfterLink && Number(pid) === CHILD && !scheduled) {
        scheduled = true;
        queueMicrotask(() => { closed = true; });
      }
      if (Number(pid) === CHILD) walked = true;
      return LINK;
    }
    return missing();
  });
  intercept(fsp, 'readlink', async (path) => executable(Number(path.split('/')[2])));
  intercept(fs, 'statSync', (path) => {
    const [, , pid, entry] = path.split('/');
    if (entry === 'exe') return { dev: 1n, ino: executable(Number(pid)) === '/fixture/cli' ? 2n : 3n };
    return { uid: UID };
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return peerOf(connection, [PIN], UID);
}

test('the pinned request is admitted after the child lets go', async (t) => {
  const verdict = await checked(t, 'release');
  assert.equal(verdict.ok, true);
  assert.equal(verdict.step, 'pinned');
  assert.equal(verdict.rescans, 1);
  assert.deepEqual(verdict.holders, [PIN]);
});

test('a child still holding the socket at the end of the short wait is refused', async (t) => {
  const verdict = await checked(t, 'keep');
  assert.equal(verdict.ok, false);
  assert.equal(verdict.step, 'pid-chain');
  assert.equal(verdict.rescans, 5);
});

for (const scenario of ['changed', 'unreadable', 'unrelated', 'restarted', 'unreadable-layout']) {
  test(`the ${scenario} holder is refused on the first scan`, async (t) => {
    const verdict = await checked(t, scenario);
    assert.equal(verdict.ok, false);
    assert.equal(verdict.step, 'pid-chain');
    assert.equal(verdict.rescans, undefined);
  });
}

test('a holder with a changed layout on the next scan is refused', async (t) => {
  const verdict = await checked(t, 'restart-on-rescan');
  assert.equal(verdict.ok, false);
  assert.equal(verdict.step, 'pid-chain');
  assert.equal(verdict.rescans, 1);
});

test('a refused holder records the checks made during the scan', async (t) => {
  const verdict = await checked(t, 'restart-on-rescan');
  assert.deepEqual(verdict.childChecks, [{
    pid: CHILD, start: '200', imageEqual: true, layoutReadable: true, layoutEqual: false,
    cmdlineBytes: 'fixture parent\0'.length, allCloseOnExec: true, pinCloseOnExec: true, userNs: true, kept: true,
  }]);
});

test('a request can settle while a child finishes starting its program', async (t) => {
  const verdict = await checked(t, 'exec-window');
  assert.equal(verdict.ok, true);
  assert.equal(verdict.step, 'pinned');
  assert.equal(verdict.rescans, 2);
  assert.equal(verdict.childChecks, undefined);
});

test("a child in the middle of its exec whose copy of the socket reads as not close-on-exec, the kernel having cleared its mark on its way to closing it, is waited for when the pin's copy is close-on-exec", async (t) => {
  const verdict = await checked(t, 'clearing');
  assert.deepEqual([verdict.ok, verdict.step, verdict.rescans, verdict.holders], [true, 'pinned', 1, [PIN]]);
});

test("a child in the middle of its exec whose copy of the socket is not close-on-exec, and neither is the pin's, keeps it across its exec: refused at once", async (t) => {
  const verdict = await checked(t, 'clearing-kept');
  assert.deepEqual([verdict.ok, verdict.step, verdict.rescans], [false, 'pid-chain', undefined]);
  assert.deepEqual(verdict.childChecks, [{
    pid: CHILD, start: '200', imageEqual: false, layoutReadable: true, layoutEqual: true,
    cmdlineBytes: 0, allCloseOnExec: false, pinCloseOnExec: false, userNs: true, kept: true,
  }]);
});

// Who reads the tables: an ordinary reader and a privileged one are answered differently once a first thread has ended.
const READERS = [['', ''], ['-root', ' (a privileged reader)']];

for (const [scenario, what] of [['ending', ''], ['ending-together', ', every thread of it'], ['ending-first', ', its first thread first'],
  ['ending-first-two', ', its first thread first and another with it']]) {
  for (const [suffix, reader] of READERS) {
    test(`a request can settle while a child that ran its program ends${what}${reader}`, async (t) => {
      const verdict = await checked(t, scenario + suffix);
      assert.deepEqual([verdict.ok, verdict.step, verdict.rescans, verdict.holders], [true, 'pinned', 1, [PIN]]);
    });
  }
}

for (const [scenario, what] of [['hiding', 'lives on and hides its files'], ['ending-thread', 'ends its first thread while another lives on with the socket'],
  ['ending-hides', 'ends its first thread while another lives on and hides its files'], ['ending-kept', 'kept the socket ends']]) {
  for (const [suffix, reader] of READERS) {
    test(`a child that runs another program and ${what} is refused at once${reader}`, async (t) => {
      const verdict = await checked(t, scenario + suffix);
      assert.deepEqual([verdict.ok, verdict.step, verdict.rescans], [false, 'pid-chain', undefined]);
      assert.deepEqual(verdict.childChecks?.map(({ pid, imageEqual }) => [pid, imageEqual]), [[CHILD, false]]);
    });
  }
}

for (const [suffix, reader] of READERS) {
  test(`a child that runs another program, its first thread ended and its other one holding the socket, is refused at once${reader}`, async (t) => {
    const verdict = await checked(t, `first-gone${suffix}`);
    assert.deepEqual([verdict.ok, verdict.step, verdict.rescans, verdict.holders.map(({ pid }) => pid)], [false, 'pid-chain', undefined, [PIN.pid, CHILD]]);
  });

  test(`a pin whose first thread has ended is read by its other one, which holds the socket${reader}`, async (t) => {
    const verdict = await checked(t, `first-gone-pin${suffix}`);
    assert.deepEqual([verdict.ok, verdict.step, verdict.holders], [true, 'pinned', [PIN]]);
  });
}

test('a process that is no child of the pin is refused at once, on its way out as well', async (t) => {
  const verdict = await checked(t, 'ending-unrelated');
  assert.deepEqual([verdict.ok, verdict.step, verdict.rescans], [false, 'pid-chain', undefined]);
});

test('another child keeps its normal settle time after the first child lets go', async (t) => {
  const verdict = await checked(t, 'mixed');
  assert.equal(verdict.ok, true);
  assert.equal(verdict.step, 'pinned');
  assert.equal(verdict.rescans, 6);
});

test('a process that hides its files and is neither a pin nor the host is unknown, and the verdict names the host it let hide', async (t) => {
  const verdict = await checked(t, 'hidden');
  assert.deepEqual([verdict.ok, verdict.step, verdict.unknown], [false, 'unreadable-unknown-pid', [{ pid: CHILD, start: '200' }]]);
  // This process, then each parent up to PID 1, each by its pid and start time.
  assert.deepEqual(verdict.host, [{ pid: process.pid, start: PIN.start }, { pid: PIN.pid, start: PIN.start }, { pid: 1, start: PIN.start }]);
});

for (const [scenario, what] of [['hidden-thread', 'whose first thread has ended'], ['hidden-own-table', 'whose own table reads']]) {
  test(`a process ${what} and of which a living thread hides its files is unknown as well`, async (t) => {
    const verdict = await checked(t, scenario);
    assert.deepEqual([verdict.ok, verdict.step, verdict.unknown], [false, 'unreadable-unknown-pid', [{ pid: CHILD, start: '200' }]]);
  });
}

test('the host hides its files: the pin that hides its own is admitted, and no host is named', async (t) => {
  const verdict = await checked(t, 'hidden-host');
  assert.deepEqual([verdict.ok, verdict.step, verdict.unknown, verdict.host], [true, 'pinned-unreadable', [], undefined]);
});

test('a child that runs another program, read holding the socket, is judged at that read: a close queued right after it does not let it through', async (t) => {
  const verdict = await checked(t, 'close-after-link');
  assert.equal(verdict.ok, false);
  assert.equal(verdict.step, 'pid-chain');
  assert.equal(verdict.rescans, undefined);
  assert.equal(verdict.childChecks?.[0]?.pid, CHILD);
  assert.equal(verdict.childChecks?.[0]?.kept, true);
});

// Measure the spawn call on the client side, including the time until the new program has started.
const clientScript = `
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { request } from 'node:http';

const [url, key] = process.argv.slice(1);
await once(process.stdin, 'data');
const samples = [];
for (let turn = 0; turn < 20; turn++) {
  const written = Promise.withResolvers();
  const answer = new Promise((resolve, reject) => {
    const req = request(url + '/v1/test', {
      agent: false, method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
    }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end('{}', written.resolve);
  });
  await written.promise;
  const at = performance.now();
  const tool = spawn('/bin/true', [], { stdio: 'ignore' });
  const ms = performance.now() - at;
  process.send(turn);
  const [status, [exit]] = await Promise.all([answer, once(tool, 'exit')]);
  samples.push({ status, exit, ms });
}
process.stdout.write(JSON.stringify(samples));
process.disconnect();
`;

test('a pinned client completes requests while it starts short-lived tools', { skip: process.platform !== 'linux', timeout: 60_000 }, async (t) => {
  const key = 'fixture-key';
  // Keep each response in flight until the client has started its tool.
  const launched = Array.from({ length: 20 }, () => Promise.withResolvers());
  let turn = 0;
  // The proxy's peer lines: a refused request is reported with the check's step, its child checks and its rescans, which
  // the failure prints, so a refusal on a loaded runner says which branch of the check refused.
  const verdicts = [];
  const proxy = await startModelProxy({
    policy: {
      id: 'test', routes: [{ method: 'POST', path: '/v1/test' }],
      keyOf: (headers) => String(headers.authorization ?? '').replace(/^Bearer /, ''),
      authHeaders: () => ({}), apply: (body) => body, usageOf: () => undefined,
    },
    model: 'fixture-model', origin: 'https://provider.invalid', price: () => 0,
    credential: () => 'fixture-provider-key',
    hooks: { beforeRequest: async () => ({}), afterRequest: async () => {} },
    peers: { mode: 'enforce' },
    log: (message, detail) => { if (detail?.event === 'model_proxy.peer') verdicts.push(detail); },
    fetch: async () => {
      await launched[turn++].promise;
      return Response.json({ ok: true });
    },
  }, key);
  const client = spawn(process.execPath, ['--input-type=module', '-e', clientScript, proxy.url, key], {
    stdio: ['pipe', 'pipe', 'inherit', 'ipc'],
  });
  t.after(async () => {
    client.kill();
    for (const gate of launched) gate.resolve();
    await proxy.close();
  });
  const closed = once(client, 'close');
  let out = '';
  client.stdout.setEncoding('utf8').on('data', (chunk) => { out += chunk; });
  client.on('message', (index) => launched[index].resolve());
  await once(client, 'spawn');
  proxy.admitProcess(client.pid);
  client.stdin.end('start');
  assert.equal((await closed)[0], 0);

  const samples = JSON.parse(out);
  assert.equal(samples.length, 20);
  t.diagnostic(`spawn durations ms: ${JSON.stringify(samples.map(({ ms }) => ms))}`);
  assert.deepEqual(samples.map(({ status, exit }) => [status, exit]), Array.from({ length: 20 }, () => [200, 0]),
    `peer verdicts: ${JSON.stringify(verdicts)}`);
});
