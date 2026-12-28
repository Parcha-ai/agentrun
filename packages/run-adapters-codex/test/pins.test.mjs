// Codex is the host's install (a pinned devDependency here, an install the host makes elsewhere): the adapter checks the
// binary it would run against the pins, and refuses a mismatch with a typed error a host maps to the run's failure line.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, existsSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { codexTarget, findCodex } from '../dist/binary.js';
import { localMachine } from '../dist/host/machine.js';
import { CODEX_ROUTES, gatewayHandler } from '../dist/host/process.js';
import { codexPins, verifyCodex, verifyCodexBinary, verifyCodexBinaryAsync } from '../dist/verify.js';
import { lockedEntry, readLock } from '../../../scripts/pnpm-lock.mjs';
import { CODE_MODE_HOST_SHA256, CODEX_BINARY_SHA256, CODEX_NPM_INTEGRITY, CODEX_VERSION, CodexNotInstalled, CodexPinMismatch } from '../dist/versions.js';

const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-pins-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
/** An executable that prints `output` when asked its version. */
function cli(name, output) {
  const path = join(ROOT, name);
  writeFileSync(path, `#!/bin/sh\necho "${output}"\n`);
  chmodSync(path, 0o755);
  return { path, sha256: createHash('sha256').update(readFileSync(path)).digest('hex') };
}
const mismatch = (pin, expected, found) => (e) => e instanceof CodexPinMismatch && e.code === 'CODEX_PIN_MISMATCH' && e.pin === pin && e.expected === expected && e.found === found;
const notInstalled = (e) => e instanceof CodexNotInstalled && e.code === 'CODEX_NOT_INSTALLED';

test('the pin is Codex 0.180.0, with a binary and a code-mode host sha256 for every target the lookup knows', () => {
  assert.equal(CODEX_VERSION, '0.180.0');
  for (const [platform, arch] of [['linux', 'x64'], ['linux', 'arm64'], ['darwin', 'x64'], ['darwin', 'arm64']]) {
    const target = codexTarget(platform, arch);
    assert.match(CODEX_BINARY_SHA256[target.target] ?? '', /^[0-9a-f]{64}$/, target.target);
    assert.match(CODE_MODE_HOST_SHA256[target.target] ?? '', /^[0-9a-f]{64}$/, `${target.target} host`);
    assert.deepEqual(codexPins(target), { version: '0.180.0', sha256: CODEX_BINARY_SHA256[target.target], packageVersion: `0.180.0-${target.pkg}`, hostSha256: CODE_MODE_HOST_SHA256[target.target] });
  }
});

test("the repository's lockfile installs exactly the pinned launcher and platform packages (version and npm sha512)", () => {
  const lock = readLock(fileURLToPath(new URL('../../../', import.meta.url)));
  for (const [name, integrity] of Object.entries(CODEX_NPM_INTEGRITY)) {
    // A platform package is an alias of @openai/codex at a platform version (npm:@openai/codex@<version>-<platform>).
    const version = name === '@openai/codex' ? CODEX_VERSION : `${CODEX_VERSION}-${name.slice('@openai/codex-'.length)}`;
    const entry = lockedEntry(lock, '@openai/codex', version);
    assert.ok(entry, `${name} is in the lockfile`);
    assert.equal(entry.resolution?.integrity, integrity, name);
  }
});

test("a binary whose sha256 is not the pinned build's is refused, typed, with the pin, what was expected and what was found", () => {
  const other = cli('other', 'codex-cli 0.164.0');
  const result = verifyCodexBinary({ path: other.path }, { version: '0.164.0', hostSha256: null, sha256: 'f'.repeat(64) });
  assert.ok(mismatch('binary_sha256', 'f'.repeat(64), other.sha256)(result), String(result));
  assert.equal(result.path, other.path);
});

test('a check told not to start Codex rests on the pinned sha256: another binary is refused, and one with none pinned', async () => {
  const mark = join(ROOT, 'started');
  const path = join(ROOT, 'marks');
  writeFileSync(path, `#!/bin/sh\necho run >> '${mark}'\necho "codex-cli 0.180.0"\n`, { mode: 0o755 });
  const sha256 = createHash('sha256').update(readFileSync(path)).digest('hex');
  const pins = { version: '0.180.0', hostSha256: null, sha256 };
  const unstarted = { start: false };
  assert.deepEqual(verifyCodexBinary({ path }, pins, unstarted), { path });
  // Another key, so not the pass just kept.
  assert.deepEqual(await verifyCodexBinaryAsync({ path }, { ...pins, packageVersion: 'other-key' }, unstarted), { path });
  assert.ok(mismatch('binary_sha256', 'f'.repeat(64), sha256)(verifyCodexBinary({ path }, { ...pins, sha256: 'f'.repeat(64) }, unstarted)));
  assert.ok(mismatch('binary_sha256', 'a pinned sha256', 'unpinned on this platform')(verifyCodexBinary({ path }, { ...pins, sha256: undefined }, unstarted)));
  assert.equal(existsSync(mark), false, 'it never started');
  assert.deepEqual(verifyCodexBinary({ path }, { ...pins, packageVersion: 'started' }), { path });
  assert.equal(existsSync(mark), true, 'positive control: the check that may start it does');
});

/** A `mib` MiB executable that says `out` when asked its version: its script, then zeros the shell never reaches (a
 *  sparse file), with its sha256, hashed here a chunk at a time. */
function large(name, out, mib) {
  const path = join(ROOT, name);
  writeFileSync(path, `#!/bin/sh\necho "${out}"\nexit 0\n`);
  truncateSync(path, mib * 2 ** 20);
  chmodSync(path, 0o755);
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  const chunk = Buffer.alloc(2 ** 20);
  for (let n; (n = readSync(fd, chunk)) > 0; ) hash.update(chunk.subarray(0, n));
  closeSync(fd);
  return { path, sha256: hash.digest('hex') };
}

test("a binary is hashed a chunk at a time, never read whole: checking a 128 MiB one leaves the process's peak memory where it was", () => {
  const big = large('large', 'codex-cli 0.164.0', 128);
  const before = process.resourceUsage().maxRSS;
  assert.deepEqual(verifyCodexBinary({ path: big.path }, { version: '0.164.0', hostSha256: null, sha256: big.sha256 }), { path: big.path });
  const grown = (process.resourceUsage().maxRSS - before) / 1024;
  assert.ok(grown < 32, `checking a 128 MiB binary raised the peak by ${Math.round(grown)} MiB`);
});

test('a binary is checked once per identity in a process: the same file answers again at once; touched, it is checked again', () => {
  const asked = join(ROOT, 'asked');
  const path = join(ROOT, 'counted');
  writeFileSync(path, `#!/bin/sh\necho x >> "${asked}"\necho "codex-cli 0.164.0"\n`);
  chmodSync(path, 0o755);
  const pins = { version: '0.164.0', hostSha256: null, sha256: createHash('sha256').update(readFileSync(path)).digest('hex') };
  const checks = () => (existsSync(asked) ? readFileSync(asked, 'utf8').split('\n').filter(Boolean).length : 0);
  assert.deepEqual(verifyCodexBinary({ path }, pins), { path });
  assert.deepEqual(verifyCodexBinary({ path }, pins), { path });
  assert.equal(checks(), 1, 'the same binary, asked its version once');
  const later = new Date(Date.now() + 5_000);
  utimesSync(path, later, later);
  assert.deepEqual(verifyCodexBinary({ path }, pins), { path });
  assert.equal(checks(), 2, 'touched: checked again');
  assert.ok(mismatch('version', '0.165.0', '0.164.0')(verifyCodexBinary({ path }, { ...pins, version: '0.165.0' })), 'other pins: checked against them');
  assert.ok(mismatch('version', '0.165.0', '0.164.0')(verifyCodexBinary({ path }, { ...pins, version: '0.165.0' })), 'a refusal is never kept');
  assert.equal(checks(), 4);
});

test("the host's check hands its event loop back while the binary answers --version, and the adapter's own check then answers from it", async () => {
  // The binary answers only once this process has run a callback it queued after starting the check: a check that held
  // the event loop (a synchronous --version) never lets that callback run once the binary has started, and the binary gives up after 5 s with another
  // version. A server ran that check in its event loop, so every request and open store transaction waited on it.
  const go = join(ROOT, 'go');
  const asked = join(ROOT, 'asked-free');
  const path = join(ROOT, 'waits');
  writeFileSync(path, `#!/bin/sh\necho x >> "${asked}"\ni=0\nwhile [ ! -e "${go}" ] && [ $i -lt 50 ]; do sleep 0.1; i=$((i+1)); done\nif [ -e "${go}" ]; then echo "codex-cli 0.164.0"; else echo "codex-cli 0.0.0"; fi\n`);
  chmodSync(path, 0o755);
  const pins = { version: '0.164.0', hostSha256: null, sha256: createHash('sha256').update(readFileSync(path)).digest('hex') };
  const checked = verifyCodexBinaryAsync({ path }, pins);
  // Released only once the binary has started (its first line writes `asked`): a check that ran --version synchronously
  // would hold this interval back until the binary gave up, so only an awaited --version passes.
  const release = setInterval(() => { if (existsSync(asked)) { clearInterval(release); writeFileSync(go, ''); } }, 10);
  assert.deepEqual(await checked, { path });
  assert.deepEqual(verifyCodexBinary({ path }, pins), { path }, "the adapter's check: answered from the host's");
  assert.equal(readFileSync(asked, 'utf8').split('\n').filter(Boolean).length, 1, 'the binary was asked its version once');
  assert.ok(mismatch('version', '0.165.0', '0.164.0')(await verifyCodexBinaryAsync({ path }, { ...pins, version: '0.165.0' })), 'a refusal, the same as the synchronous check gives');
});

test('a binary that reports another version is refused, typed; the pinned one passes', () => {
  const newer = cli('newer', 'codex-cli 0.165.0');
  assert.ok(mismatch('version', '0.164.0', '0.165.0')(verifyCodexBinary({ path: newer.path }, { version: '0.164.0', hostSha256: null, sha256: newer.sha256 })));
  const odd = cli('odd', 'not codex');
  assert.ok(mismatch('version', '0.164.0', '"not codex"')(verifyCodexBinary({ path: odd.path }, { version: '0.164.0', hostSha256: null })));
  const right = cli('right', 'codex-cli 0.164.0');
  assert.deepEqual(verifyCodexBinary({ path: right.path }, { version: '0.164.0', hostSha256: null, sha256: right.sha256 }), { path: right.path });
});

test("a platform package of another release is refused before the binary is read", () => {
  const right = cli('pkg', 'codex-cli 0.164.0');
  const result = verifyCodexBinary({ path: right.path, packageVersion: '0.165.0-linux-x64' }, { version: '0.164.0', hostSha256: null, sha256: right.sha256, packageVersion: '0.164.0-linux-x64' });
  assert.ok(mismatch('package_version', '0.164.0-linux-x64', '0.165.0-linux-x64')(result));
});

test("a relative CODEX_BIN is checked and run as one absolute path: the session starts it from its own empty directory", async () => {
  const right = cli('relative', 'codex-cli 0.164.0');
  // The host names it from its own working directory, where it is; the session's directory has no such file.
  const host = process.cwd();
  process.chdir(ROOT);
  let result;
  try {
    result = verifyCodexBinary({ path: './relative' }, { version: '0.164.0', hostSha256: null, sha256: right.sha256 });
  } finally {
    process.chdir(host);
  }
  const route = { routes: CODEX_ROUTES, models: { model: 'luna-test' }, credential: () => 'provider-secret', target: 'https://provider.invalid' };
  const acquire = localMachine({ dir: mkdtempSync(join(ROOT, 'session-')), proxy: { hooks: { beforeRequest: async () => {}, afterRequest: async () => {} }, tools: [] } });
  const machine = await acquire({ ctx: { runId: 'relative-bin' }, model: gatewayHandler(route) });
  try {
    const child = await machine.spawn({ command: result.path, args: ['--version'], env: { HOME: machine.dirs.home } });
    const lines = [];
    for await (const line of child.lines()) lines.push(line);
    await child.exited;
    assert.deepEqual(lines, ['codex-cli 0.164.0'], 'the checked binary runs from the session directory');
  } finally {
    await machine.close();
  }
  assert.equal(result.path, right.path);
});

test('no binary, a path with no file, or a file that cannot run is "not installed", typed, naming the install line', () => {
  for (const found of [undefined, { path: join(ROOT, 'missing') }]) {
    const result = verifyCodexBinary(found, { version: '0.164.0', hostSha256: null });
    assert.ok(notInstalled(result), String(result));
    assert.match(result.message, /npm install --save-exact @openai\/codex@0\.180\.0/);
  }
  const notRunnable = join(ROOT, 'not-runnable');
  writeFileSync(notRunnable, 'data');
  assert.ok(notInstalled(verifyCodexBinary({ path: notRunnable }, { version: '0.164.0', hostSha256: null })));
  assert.throws(() => verifyCodex({ path: join(ROOT, 'missing-too') }), notInstalled);
  assert.throws(() => verifyCodex({ path: cli('thrown', 'codex-cli 0.1.0').path }, { version: '0.164.0', hostSha256: null }), mismatch('version', '0.164.0', '0.1.0'));
});

test("this machine's installed Codex is the pinned build: its package version, sha256 and reported version", { skip: !findCodex()?.packageVersion && 'no Codex platform package installed here' }, () => {
  const found = findCodex();
  assert.equal(found.packageVersion, `0.180.0-${codexTarget().pkg}`);
  assert.deepEqual(verifyCodex(found), { path: found.path });
});
