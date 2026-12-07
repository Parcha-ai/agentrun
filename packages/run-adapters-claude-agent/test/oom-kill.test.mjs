// A CLI the kernel's OOM kill ended is not restarted mid-turn (harness.ts cliExited): its turn fails in those words. The
// kernel tells no process whom it killed, so it is read from the CLI's SIGKILL that its drive didn't send and a rise of
// its cgroup's OOM kills (memory.events oom_kill) while it ran (oom.ts).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CLI_OOM_KILLED, cgroupOomKills, oomKilledCli } from '../dist/oom.js';

test("a CLI's exit is the kernel's OOM kill only when it died of SIGKILL its drive didn't send while its cgroup's OOM kills rose", () => {
  assert.equal(oomKilledCli({ signal: 'SIGKILL', stopped: false, before: 2, after: 3 }), true);
  assert.equal(oomKilledCli({ signal: 'SIGKILL', stopped: false, before: 2, after: 2 }), false, 'no kill counted: another SIGKILL');
  assert.equal(oomKilledCli({ signal: 'SIGKILL', stopped: true, before: 2, after: 3 }), false, 'the drive stopped it (its signal, a lost link): its own SIGKILL');
  assert.equal(oomKilledCli({ signal: null, stopped: false, before: 2, after: 3 }), false, 'it exited itself: another run was the one killed');
  assert.equal(oomKilledCli({ signal: 'SIGTERM', stopped: false, before: 2, after: 3 }), false);
  assert.equal(oomKilledCli({ signal: 'SIGKILL', stopped: false, before: undefined, after: 3 }), false, 'a count not read is no');
  assert.equal(oomKilledCli({ signal: 'SIGKILL', stopped: false, before: 2, after: undefined }), false);
  assert.match(CLI_OOM_KILLED, /OOM kill.*not restarted/);
});

test("the OOM kills of the process's cgroup: cgroup v2 memory.events oom_kill, none under v1 or where it can't be read", () => {
  const files = { '/sys/fs/cgroup/pod/c/memory.events': 'low 0\nhigh 0\nmax 9\noom 2\noom_kill 2\noom_group_kill 0\n', '/sys/fs/cgroup/memory.events': 'oom_kill 7\n' };
  const read = (path) => {
    if (!(path in files)) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
    return files[path];
  };
  assert.equal(cgroupOomKills(read, () => '0::/pod/c\n'), 2);
  assert.equal(cgroupOomKills(read, () => '0::/\n'), 7);
  assert.equal(cgroupOomKills(read, () => '4:memory:/pod/c\n'), undefined, 'cgroup v1');
  assert.equal(cgroupOomKills(read, () => '0::/gone\n'), undefined);
  assert.equal(cgroupOomKills(() => 'oom 0\n', () => '0::/x\n'), undefined, 'a kernel without the count');
  // Where it runs: a number on a cgroup v2 host, else undefined, never thrown.
  const here = cgroupOomKills();
  assert.ok(here === undefined || Number.isInteger(here));
});
