// The one machine-path rule (machine-path.mjs), as export-source.mjs and verify-packages.mjs both apply it. The paths are
// joined from parts so this file holds none the rule would find.
import assert from 'node:assert/strict';
import test from 'node:test';
import { MACHINE_PATH } from './machine-path.mjs';

const path = (...parts) => ['', ...parts].join('/');

test('a home folder is a machine path: a user name under home or Users, or under a drive\'s Users folder', () => {
  // A user name is anything but a separator, whitespace or a colon: one beyond ASCII and one with a sign are names too.
  for (const text of [path('home', 'bob', 'x'), path('Users', 'alice', 'x'), `"${path('Users', 'Sharedfolks', 'x')}"`, ['C:', 'Users', 'carol', 'x'].join('\\'), path('Users', 'josé', 'project', ''), path('home', 'user+build', 'project', ''), ['C:', 'Users', 'renée', 'x'].join('\\')]) {
    assert.ok(MACHINE_PATH.test(text), text);
  }
});

test('the VM account `user` is not a machine path, and a name that only starts with it still is', () => {
  for (const text of [path('home', 'user', 'Desktop', 'a.raw'), path('home', 'user', 'x'), `"path": "${path('home', 'user', 'NetIncome.xlsx')}"`]) {
    assert.equal(MACHINE_PATH.test(text), false, text);
  }
  for (const text of [path('home', 'userx', 'a'), path('home', 'users', 'a'), path('home', 'ubuntu', 'a'), path('home', 'dana', 'a'), `${path('home', 'user', 'x')} ${path('home', 'dana', 'y')}`]) {
    assert.ok(MACHINE_PATH.test(text), text);
  }
});

test('`.` and `..` under home or Users are no user name (a path-traversal input names no one\'s home); a home folder past them still is', () => {
  for (const text of [path('home', '..', 'etc'), path('home', '.', 'x'), path('Users', '..', 'etc'), path('Users', '.', 'x'), ['C:', 'Users', '..', 'x'].join('\\'), ['C:', 'Users', '.', 'x'].join('\\')]) {
    assert.equal(MACHINE_PATH.test(text), false, text);
  }
  for (const text of [path('home', 'alice', 'x'), path('home', '..', 'home', 'dana', 'x'), path('home', '...', 'x'), path('home', '..x', 'y'), path('Users', 'alice', 'x')]) {
    assert.ok(MACHINE_PATH.test(text), text);
  }
});

test('macOS\'s shared folder, an API route template and a passwd line are not', () => {
  for (const text of [path('Users', 'Shared', 'agentrun', 'labels.json'), ['C:', 'Users', 'Shared', 'x'].join('\\'), `/agents/{agent_id}${path('home', 'files', '{path}')}`, `pda:x:1500:1500::${path('home', 'pda:')}bin/bash`]) {
    assert.equal(MACHINE_PATH.test(text), false, text);
  }
});
