// walkBeyondOthers: what a runner checks before it runs a file as itself (serve's state-seed make runs Codex so), for
// every user but root and the runner, by the entries' owners and mode bits: access(2) answers only for this process.
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { walkBeyondOthers } from '@parcha/agentrun-harness-codex';

const me = process.getuid();

function tree(t) {
  const top = realpathSync(mkdtempSync(join(tmpdir(), 'agentrun-walk-others-')));
  t.after(() => rmSync(top, { recursive: true, force: true }));
  chmodSync(top, 0o755);
  const bin = join(top, 'pkg', 'bin');
  mkdirSync(bin, { recursive: true, mode: 0o755 });
  const exe = join(bin, 'codex');
  writeFileSync(exe, '#!/bin/sh\n', { mode: 0o755 });
  chmodSync(exe, 0o755);
  return { top, bin, exe };
}

test('a file whose every entry is root\'s or the runner\'s, in folders no other user writes, is beyond them: its real path', (t) => {
  const { top, exe } = tree(t);
  // A link on the way, the runner's, in a folder only it writes: walked as an entry of its own.
  symlinkSync(join(top, 'pkg'), join(top, 'current'));
  const walked = walkBeyondOthers(join(top, 'current', 'bin', 'codex'), me);
  assert.ok('real' in walked, walked.why);
  assert.equal(walked.real, exe);
  assert.ok(walked.entries.includes(join(top, 'current')), 'the link is an entry of the walk');
});

test('a folder on the way its group or every user may write lets them put another file there: refused, naming it', (t) => {
  const { top, bin, exe } = tree(t);
  for (const [mode, who] of [[0o775, 'its group'], [0o757, 'every user'], [0o777, 'every user']]) {
    chmodSync(bin, mode);
    assert.deepEqual(walkBeyondOthers(exe, me), { why: `${bin} is writable by ${who}` }, mode.toString(8));
  }
  // Sticky (as /tmp), a folder every user writes keeps them from renaming an entry not their own.
  chmodSync(bin, 0o1777);
  assert.ok('real' in walkBeyondOthers(exe, me));
  chmodSync(bin, 0o755);
  // A link's folder counts as the file's: one every user writes lets them retarget the way.
  chmodSync(top, 0o777);
  symlinkSync(join(top, 'pkg'), join(top, 'current'));
  const via = join(top, 'current', 'bin', 'codex');
  assert.deepEqual(walkBeyondOthers(via, me), { why: `${top} is writable by every user, and holds ${join(top, 'current')}, a link on the way to ${via}` });
});

test('the file itself writable by its group or every user: refused', (t) => {
  const { exe } = tree(t);
  chmodSync(exe, 0o775);
  assert.deepEqual(walkBeyondOthers(exe, me), { why: `${exe} is writable by its group` });
  chmodSync(exe, 0o757);
  assert.deepEqual(walkBeyondOthers(exe, me), { why: `${exe} is writable by every user` });
});

// As root, every entry this test makes is root's, which the walk trusts: there is no other user's entry to make.
test('an entry of a user that is neither root nor the runner: refused, by its owner, whatever its mode', { skip: me === 0 && 'every entry is root\'s as root' }, (t) => {
  const { top, exe } = tree(t);
  // The runner as another uid than this test's: every entry this test made is then another user's.
  const runner = me + 1;
  const walked = walkBeyondOthers(exe, runner);
  assert.ok('why' in walked);
  assert.match(walked.why, new RegExp(`is uid ${me}'s, neither root's nor this runner's \\(uid ${runner}\\)$`));
});

test('a path that is not absolute, or not there, is refused', (t) => {
  const { top } = tree(t);
  assert.deepEqual(walkBeyondOthers('pkg/bin/codex', me), { why: 'pkg/bin/codex is not an absolute path' });
  assert.deepEqual(walkBeyondOthers(join(top, 'gone'), me), { why: `${join(top, 'gone')} can't be read: ENOENT` });
});
