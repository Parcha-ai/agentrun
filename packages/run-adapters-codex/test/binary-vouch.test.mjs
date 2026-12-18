// A host that runs each run in a process of its own checks Codex once (codexBinaryVouch: the binary's sha256 and each
// code-mode host's against the pins, then `codex --version`), while the binary and its hosts stay the same files, and
// hands the run's process its pass, which that process keeps (keepCodexBinaryVouch) in place of a read and a `--version`
// of its own. The pass names the binary as it was (path, device, inode, size, change times) and, through the check's
// key, each code-mode host as it was: a binary rewritten or replaced since, or a host swapped, is checked again in the
// run's process, and a tampered one is refused there in the words it always was. A target with no binary sha256 pinned,
// or whose code-mode host is left unchecked (hostSha256 null) or unpinned, is vouched for by no one: each process checks
// it itself.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import * as verify from '../dist/verify.js';
import { CODEX_VERSION } from '../dist/versions.js';

const VERIFY = pathToFileURL(new URL('../dist/verify.js', import.meta.url).pathname).href;
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-vouch-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const sha = (text) => createHash('sha256').update(text).digest('hex');
const HOST = 'the pinned host';
let n = 0;

/** Codex in a folder of its own: `bin/codex`, counting each run in `runs` and saying the pinned version, and its
 *  code-mode host beside it; pins of their bytes. */
function codexAt() {
  const dir = join(ROOT, `codex-${++n}`);
  mkdirSync(join(dir, 'bin'), { recursive: true });
  const runs = join(dir, 'runs');
  writeFileSync(runs, '');
  const text = `#!/bin/sh\necho run >> '${runs}'\necho "codex-cli ${CODEX_VERSION}"\n`;
  const path = join(dir, 'bin', 'codex');
  writeFileSync(path, text);
  chmodSync(path, 0o755);
  const host = join(dir, 'bin', 'codex-code-mode-host');
  writeFileSync(host, HOST);
  return { dir, path, host, text, runs: () => readFileSync(runs, 'utf8').split('\n').filter(Boolean).length, pins: { version: CODEX_VERSION, sha256: sha(text), hostSha256: sha(HOST) } };
}

/** `text` put in place of the file at `path` as a new file renamed over it: another inode, the same bytes or not. */
function replace(path, text, mode = 0o755) {
  writeFileSync(`${path}.next`, text);
  chmodSync(`${path}.next`, mode);
  renameSync(`${path}.next`, path);
}

/** Its change time moved past the one a pass recorded (a write lands on the next tick of a coarse clock). */
function untilCtimeMoves(path, write) {
  const before = statSync(path, { bigint: true }).ctimeNs;
  for (let i = 0; i < 200; i++) {
    write();
    if (statSync(path, { bigint: true }).ctimeNs !== before) return;
    spawnSync('sleep', ['0.01']);
  }
  assert.fail(`${path}'s change time never moved`);
}

const CHILD = `
const [verifyUrl, path, vouchText, pinsText] = process.argv.slice(1);
const verify = await import(verifyUrl);
const pins = JSON.parse(pinsText);
const vouch = JSON.parse(vouchText);
const kept = vouch === null ? false : verify.keepCodexBinaryVouch({ path }, vouch, pins);
const shown = (r) => (r instanceof Error ? { error: r.name, pin: r.pin } : r);
const result = await verify.verifyCodexBinaryAsync({ path }, pins);
const again = verify.verifyCodexBinary({ path }, pins);
console.log(JSON.stringify({ kept, result: shown(result), again: shown(again) }));
`;

/** What a run's own process (a fresh one) makes of Codex at `path` handed `vouch` (none: no pass). */
function runProcess(path, vouch, pins) {
  // The pass as JSON: it holds NUL separators, which an argument can't.
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', CHILD, VERIFY, path, JSON.stringify(vouch ?? null), JSON.stringify(pins)], { env: { PATH: process.env.PATH }, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout.trim().split('\n').at(-1));
}

test("a run's process keeps the host's pass of Codex: no sha256 read and no --version of its own", async () => {
  const one = codexAt();
  assert.equal(typeof verify.codexBinaryVouch, 'function', 'verify.ts codexBinaryVouch');
  const vouch = await verify.codexBinaryVouch({ path: one.path }, one.pins);
  assert.equal(typeof vouch, 'string');
  assert.equal(one.runs(), 1, "the host's check ran --version once");
  assert.equal(await verify.codexBinaryVouch({ path: one.path }, one.pins), vouch, 'the same pass while the files are the same');
  assert.equal(one.runs(), 1, 'and ran nothing more');
  const seen = runProcess(one.path, vouch, one.pins);
  assert.deepEqual(seen, { kept: true, result: { path: one.path }, again: { path: one.path } });
  // Codex's check reads its sha256s before its --version, and runs --version only once they match: a process whose
  // check answered from the pass ran neither.
  assert.equal(one.runs(), 1, "the run's process ran no check of its own");
});

test('a binary rewritten in place since the pass (its change time moved) is checked again in the run\'s process; tampered, it is refused there', async () => {
  const same = codexAt();
  const vouch = await verify.codexBinaryVouch({ path: same.path }, same.pins);
  untilCtimeMoves(same.path, () => writeFileSync(same.path, same.text));
  const rewritten = runProcess(same.path, vouch, same.pins);
  assert.equal(rewritten.kept, false, 'a pass of the file as it was is not kept');
  assert.deepEqual(rewritten.result, { path: same.path }, 'checked here, the same bytes pass');
  assert.equal(same.runs(), 2, 'with a --version of its own');

  const bad = codexAt();
  const badVouch = await verify.codexBinaryVouch({ path: bad.path }, bad.pins);
  untilCtimeMoves(bad.path, () => appendFileSync(bad.path, '# tampered\n'));
  const tampered = runProcess(bad.path, badVouch, bad.pins);
  assert.equal(tampered.kept, false);
  assert.deepEqual(tampered.result, { error: 'CodexPinMismatch', pin: 'binary_sha256' });
  assert.deepEqual(tampered.again, { error: 'CodexPinMismatch', pin: 'binary_sha256' }, "the adapter's own check refuses it too");
});

test("a binary replaced since the pass (another inode, the same bytes) is checked again in the run's process", async () => {
  const one = codexAt();
  const vouch = await verify.codexBinaryVouch({ path: one.path }, one.pins);
  replace(one.path, one.text);
  const seen = runProcess(one.path, vouch, one.pins);
  assert.equal(seen.kept, false);
  assert.deepEqual(seen.result, { path: one.path });
  assert.equal(one.runs(), 2);
});

test("a code-mode host swapped since the pass is checked again in the run's process: the same bytes pass, another build is refused", async () => {
  const same = codexAt();
  const vouch = await verify.codexBinaryVouch({ path: same.path }, same.pins);
  replace(same.host, HOST, 0o644);
  const swapped = runProcess(same.path, vouch, same.pins);
  assert.equal(swapped.kept, false, 'the pass names the host as it was');
  assert.deepEqual(swapped.result, { path: same.path });
  assert.equal(same.runs(), 2, 'with a check of its own');

  const other = codexAt();
  const otherVouch = await verify.codexBinaryVouch({ path: other.path }, other.pins);
  replace(other.host, 'another host', 0o644);
  const refused = runProcess(other.path, otherVouch, other.pins);
  assert.equal(refused.kept, false);
  assert.deepEqual(refused.result, { error: 'CodexPinMismatch', pin: 'code_mode_host_sha256' });

  // A host put where Codex looks first (codex-resources, in a package's layout) after the pass: also another key.
  const added = codexAt();
  const addedVouch = await verify.codexBinaryVouch({ path: added.path }, added.pins);
  mkdirSync(join(added.dir, 'codex-resources'));
  writeFileSync(join(added.dir, 'codex-resources', 'codex-code-mode-host'), 'another host');
  const found = runProcess(added.path, addedVouch, added.pins);
  assert.equal(found.kept, false);
  assert.deepEqual(found.result, { error: 'CodexPinMismatch', pin: 'code_mode_host_sha256' });
});

test('a target with no binary sha256 pinned, or its code-mode host unchecked (null) or unpinned, is vouched for by no one, and a pass handed for it is not kept', async () => {
  for (const [why, change] of [['no binary sha256', { sha256: undefined }], ['binary sha256 empty', { sha256: '' }], ['host sha256 empty', { hostSha256: '' }], ['host left unchecked', { hostSha256: null }], ['host unpinned', { hostSha256: undefined }]]) {
    const one = codexAt();
    const pins = { ...one.pins, ...change };
    assert.equal(await verify.codexBinaryVouch({ path: one.path }, pins), undefined, why);
    assert.equal(one.runs(), 0, `${why}: the host ran nothing to vouch with`);
    // A pass made against the full pins, handed with these: never kept, so these pins' own check runs.
    const forged = await verify.codexBinaryVouch({ path: one.path }, one.pins);
    assert.equal(typeof forged, 'string');
    assert.equal(verify.keepCodexBinaryVouch({ path: one.path }, forged, pins), false, `${why}: nothing kept`);
  }
});

test('a check that fails is vouched for by no one; a pass named for another binary is not kept', async () => {
  const one = codexAt();
  const wrong = { ...one.pins, version: '0.0.1' };
  assert.equal(await verify.codexBinaryVouch({ path: one.path }, wrong), undefined, 'another version is no pass');
  const two = codexAt();
  const twoVouch = await verify.codexBinaryVouch({ path: two.path }, two.pins);
  const seen = runProcess(one.path, twoVouch, one.pins);
  assert.equal(seen.kept, false, "another binary's pass");
  assert.deepEqual(seen.result, { path: one.path });
  assert.equal(verify.keepCodexBinaryVouch({ path: one.path }, 'not-a-pass', one.pins), false);
  assert.equal(verify.keepCodexBinaryVouch({ path: one.path }, undefined, one.pins), false);
});
