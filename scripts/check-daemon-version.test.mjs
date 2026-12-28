// The daemon's version moves with its source (scripts/check-daemon-version.mjs), over this checkout's record and over
// scratch repositories whose daemon changes.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sourceDigest } from '../packages/computer/scripts/daemon-source.mjs';
import { DAEMON_SHA256, DAEMON_SOURCE, DAEMON_VERSION } from '../packages/computer/src/daemon-version.ts';
import { check, raised, RECORD_FILE, recordOf } from './check-daemon-version.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test("this checkout's record is its daemon source, and the file reads as its exports say", () => {
  assert.deepEqual(check(ROOT), { version: DAEMON_VERSION, source: DAEMON_SOURCE, sha256: { ...DAEMON_SHA256 } });
});

test('a version is raised by its first part that differs, as a number', () => {
  assert.equal(raised('0.1.0-beta.1203', '0.1.0-beta.1202'), true);
  assert.equal(raised('0.1.0-beta.10000', '0.1.0-beta.9999'), true);
  assert.equal(raised('0.2.0-beta.1', '0.1.0-beta.1202'), true);
  assert.equal(raised('0.1.0-beta.1202', '0.1.0-beta.1202'), false);
  assert.equal(raised('0.1.0-beta.1201', '0.1.0-beta.1202'), false);
  assert.throws(() => raised('1202', '0.1.0-beta.1202'), /is not <major>\.<minor>\.<patch>-beta\.<number>/);
});

/** A repository whose one commit holds a daemon and its record; edit changes the tree and commits it. */
function repository(t) {
  const root = mkdtempSync(join(tmpdir(), 'daemon-version-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8' }).trim();
  const write = (path, text) => (mkdirSync(dirname(join(root, path)), { recursive: true }), writeFileSync(join(root, path), text));
  const digest = () => sourceDigest(join(root, 'packages/computer/daemon'));
  const shipped = readFileSync(join(ROOT, RECORD_FILE), 'utf8');
  const record = ({ version = DAEMON_VERSION, source = digest(), amd64 = DAEMON_SHA256.amd64 } = {}) =>
    write(RECORD_FILE, shipped.replace(DAEMON_VERSION, version).replace(DAEMON_SOURCE, source).replace(DAEMON_SHA256.amd64, amd64));
  const daemon = (text) => write('packages/computer/daemon/main.go', text);
  const commit = () => (git('add', '-A'), git('commit', '-qm', 'x', '--allow-empty'), git('rev-parse', 'HEAD'));
  git('init', '-q');
  return { root, record, daemon, write, commit, digest };
}

/** This checkout's version with its last number one higher: what a changed daemon is recorded with. */
const NEXT_VERSION = DAEMON_VERSION.replace(/\d+$/, (last) => String(Number(last) + 1));

test('a daemon source changed with nothing recorded fails; recorded without a raised version fails; raised passes', t => {
  const { root, record, daemon, commit, digest } = repository(t);
  daemon('package main\n');
  record();
  const base = commit();
  assert.equal(check(root, base).version, DAEMON_VERSION);
  daemon('package main\n\nfunc main() {}\n');
  commit();
  assert.throws(() => check(root, base), /the daemon's source is sha256:[0-9a-f]{64}, and packages\/computer\/src\/daemon-version\.ts records/);
  record();
  commit();
  assert.throws(() => check(root, base), new RegExp(`its version went from ${DAEMON_VERSION} to ${DAEMON_VERSION}: raise DAEMON_VERSION`));
  record({ version: '0.1.0-beta.1201' });
  commit();
  assert.throws(() => check(root, base), /raise DAEMON_VERSION above/);
  record({ version: NEXT_VERSION });
  commit();
  assert.equal(check(root, base).source, digest());
});

test('other bytes from the same source (another Go build) need a raised version too', t => {
  const { root, record, daemon, commit } = repository(t);
  daemon('package main\n');
  record();
  const base = commit();
  record({ amd64: 'f'.repeat(64) });
  commit();
  assert.throws(() => check(root, base), /raise DAEMON_VERSION above/);
});

test('the base is the commit both share, one with no record is compared with nothing, and so is no base', t => {
  const { root, record, daemon, write, commit } = repository(t);
  write('README.md', 'x\n');
  const before = commit();
  daemon('package main\n');
  record();
  commit();
  for (const base of [before, undefined, '', '0'.repeat(40)]) assert.equal(check(root, base).version, DAEMON_VERSION);
});

test('a record that lacks a value is refused by name', () => {
  assert.throws(() => recordOf('export const DAEMON_VERSION = "0.1.0-beta.1";\n'), /names no DAEMON_SOURCE/);
});
