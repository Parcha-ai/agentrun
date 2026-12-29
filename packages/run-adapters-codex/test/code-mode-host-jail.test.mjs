// The code-mode host's jail (src/host-jail.ts), without the jail itself: the wrapper an install writes where Codex looks
// for its host first, as a pin of the adapter's own; what it runs under each value the adapter tells it; the check of a
// package holding it; and the adapter's gate. With the jail required, a code-mode model's session opens only with the
// wrapper in Codex's package and the jail there, else it is refused in words before Codex starts, while a classic
// model's still opens; with it off, the host runs as Codex starts it and the adapter says so once.
// code-mode-host-jailed.test.mjs runs the real host under the real jail.
//
// The gate's cases run the pinned binary: without it they skip; with AGENTRUN_CODEX_REQUIRE_BINARY=1 (CI) a missing or
// different one fails.
import assert from 'node:assert/strict';
import childProcess, { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { CodexHostJailNotInstalled, codexAdapter } from '@parcha/agentrun-harness-codex';
import { findCodex } from '../dist/binary.js';
import { CODE_MODE_HOST_WRAPPER, codeModeHostJailOf, heldBackEnv, HOST_JAIL_ENV, HOST_JAIL_FLAGS, HOST_PATH_ENV, hostJailFor, heldReadOnly, hostWrapperOf, installHostWrapper, replaceableBy, walkBeyond } from '../dist/host-jail.js';
import { trustedCodex } from './trusted-codex.mjs';
import { verifyCodexBinary, verifyCodexBinaryAsync } from '../dist/verify.js';
import { CODE_MODE_HOST_WRAPPER_SHA256, CODEX_VERSION, CodexNotInstalled, CodexPinMismatch } from '../dist/versions.js';

const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-host-jail-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const HOST = 'codex-code-mode-host';
let n = 0;

test('the wrapper is its pin, byte for byte, and passes the jail the flags its Go tests run the host probe with', () => {
  assert.equal(sha(CODE_MODE_HOST_WRAPPER), CODE_MODE_HOST_WRAPPER_SHA256);
  assert.ok(CODE_MODE_HOST_WRAPPER.includes(` exec --parent "$PPID" ${HOST_JAIL_FLAGS.join(' ')} --read "$${HOST_PATH_ENV}" -- "$${HOST_PATH_ENV}" --listen grpc+stdio:// ;;`), CODE_MODE_HOST_WRAPPER);
  const goTest = readFileSync(fileURLToPath(new URL('../../serve/runas/jail/host_test.go', import.meta.url)), 'utf8');
  const goFlags = /var hostFlags = \[\]string\{([^}]*)\}/.exec(goTest)?.[1];
  assert.ok(goFlags, 'host_test.go names hostFlags');
  assert.deepEqual(JSON.parse(`[${goFlags}]`), [...HOST_JAIL_FLAGS]);
  // The memory the host needs, as measured on the pinned build: V8's 1.35 TiB reservation under the address space,
  // its writable 0.51 GiB under RLIMIT_DATA, with room for a script that reads a million records (72 MB of JSON) and
  // not for one that grows without end.
  const flag = (name) => Number(HOST_JAIL_FLAGS[HOST_JAIL_FLAGS.indexOf(name) + 1]);
  assert.ok(flag('--memory') > 1452344928 * 1024, 'the address space holds the host\'s VmPeak');
  assert.ok(flag('--data') > 927 * 1024 ** 2 * 1.5, 'RLIMIT_DATA leaves a big script room over the host\'s own VmData');
  assert.ok(flag('--data') < 2 * 1024 ** 3, 'RLIMIT_DATA ends a script that grows without end');
});

test('the setting is serve\'s script jail\'s: off when unset or "off", required with its jail, else misset', () => {
  assert.deepEqual(codeModeHostJailOf({}), { mode: 'off' });
  assert.deepEqual(codeModeHostJailOf({ AGENTRUN_SCRIPT_JAIL: ' off ' }), { mode: 'off' });
  assert.deepEqual(codeModeHostJailOf({ AGENTRUN_SCRIPT_JAIL: 'required' }), { mode: 'required', binary: '/usr/local/bin/agentrun-jail' });
  assert.deepEqual(codeModeHostJailOf({ AGENTRUN_SCRIPT_JAIL: 'required', AGENTRUN_SCRIPT_JAIL_PATH: '/opt/jail' }), { mode: 'required', binary: '/opt/jail' });
  assert.deepEqual(codeModeHostJailOf({ AGENTRUN_SCRIPT_JAIL: 'on' }), { mode: 'misset', value: 'on' });
});

/** A package's layout: codex-package.json, bin/codex (says the pinned version), bin/codex-code-mode-host (`host`, a
 *  script that says it ran and how; null for none), codex-resources/, and the wrapper written there by installHostWrapper. */
function fakePackage({ wrapper = true, json = true, host = 'real' } = {}) {
  const pkg = join(ROOT, `pkg-${++n}`);
  for (const sub of ['bin', 'codex-resources']) mkdirSync(join(pkg, sub), { recursive: true });
  const codex = join(pkg, 'bin', 'codex');
  writeFileSync(codex, `#!/bin/sh\necho "codex-cli ${CODEX_VERSION}"\n`, { mode: 0o755 });
  if (host !== null) writeFileSync(join(pkg, 'bin', HOST), `#!/bin/sh\necho "${host} host ran: $*; ${HOST_JAIL_ENV}=\${${HOST_JAIL_ENV}-unset}"\n`, { mode: 0o755 });
  if (json) writeFileSync(join(pkg, 'codex-package.json'), JSON.stringify({ layoutVersion: 1, version: CODEX_VERSION, entrypoint: 'bin/codex', resourcesDir: 'codex-resources', pathDir: 'codex-path' }));
  if (wrapper && json) installHostWrapper(codex);
  return { pkg, codex, wrapper: join(pkg, 'codex-resources', HOST), host: join(pkg, 'bin', HOST) };
}

/** A stand-in jail: says the argv it was given, one argument a line. */
function fakeJail() {
  const jail = join(ROOT, `jail-${++n}`);
  writeFileSync(jail, '#!/bin/sh\necho jail; for a in "$@"; do echo "$a"; done\n', { mode: 0o755 });
  return jail;
}

/** The wrapper at `path` run as Codex runs it (or with `args`), told `told` (undefined: nothing). */
function runWrapper(path, told, args = ['--listen', 'grpc+stdio://'], more = {}) {
  const env = { PATH: '/usr/bin:/bin', ...(told !== undefined ? { [HOST_JAIL_ENV]: told } : {}), ...more };
  const r = spawnSync(path, args, { env, encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test('the wrapper runs the host it is told, by the real path the adapter checked, under the jail it is told, as its pid\'s caller, with the host\'s flags and nothing else', () => {
  const p = fakePackage();
  const jail = fakeJail();
  const r = runWrapper(p.wrapper, jail, undefined, { [HOST_PATH_ENV]: p.host });
  assert.equal(r.code, 0, r.err);
  const argv = r.out.trim().split('\n');
  assert.equal(argv[0], 'jail');
  assert.deepEqual(argv.slice(1, 3), ['exec', '--parent']);
  assert.match(argv[3], /^\d+$/);
  assert.deepEqual(argv.slice(4), [...HOST_JAIL_FLAGS, '--read', p.host, '--', p.host, '--listen', 'grpc+stdio://']);
});

// The wrapper never resolves a name itself: it execs the path the adapter's walk ended at, whatever the file beside it
// is by then. Told another path, it runs that one, never the one beside it; told none, or a relative one, nothing.
test('the wrapper execs the host path it is told, never a name it finds beside itself; told no host path, it runs nothing', () => {
  const p = fakePackage();
  const jail = fakeJail();
  const elsewhere = join(dirname(p.host), 'checked-host');
  copyFileSync(p.host, elsewhere);
  const told = runWrapper(p.wrapper, jail, undefined, { [HOST_PATH_ENV]: elsewhere });
  assert.equal(told.code, 0, told.err);
  assert.deepEqual(told.out.trim().split('\n').slice(-6), ['--read', elsewhere, '--', elsewhere, '--listen', 'grpc+stdio://']);
  assert.ok(!told.out.includes(p.host + '\n'), `the host beside it is never named: ${told.out}`);
  for (const more of [{}, { [HOST_PATH_ENV]: '' }, { [HOST_PATH_ENV]: 'bin/codex-code-mode-host' }]) {
    const r = runWrapper(p.wrapper, jail, undefined, more);
    assert.equal(r.code, 126, `${JSON.stringify(more)}: ${JSON.stringify(r)}`);
    assert.equal(r.out, '', `${JSON.stringify(more)}: it ran something: ${r.out}`);
    assert.match(r.err, new RegExp(`${HOST_PATH_ENV} names no host; nothing ran`));
  }
});

test('told "off", the wrapper runs the real host as Codex would; told nothing, anything else, or with other arguments, it runs nothing', () => {
  const p = fakePackage();
  const off = runWrapper(p.wrapper, 'off');
  assert.equal(off.code, 0, off.err);
  assert.equal(off.out.trim(), `real host ran: --listen grpc+stdio://; ${HOST_JAIL_ENV}=off`);
  for (const [told, args, says] of [
    [undefined, undefined, `${HOST_JAIL_ENV} names no jail`],
    ['', undefined, `${HOST_JAIL_ENV} names no jail`],
    ['unset', undefined, `${HOST_JAIL_ENV} names no jail`],
    ['agentrun-jail', undefined, `${HOST_JAIL_ENV} names no jail`],
    [fakeJail(), ['--listen', 'grpc://127.0.0.1:9'], 'Codex passed arguments this wrapper does not know'],
    [fakeJail(), [], 'Codex passed arguments this wrapper does not know'],
    ['off', ['--listen', 'grpc+stdio://', '--codex-ui-plugin-process'], 'Codex passed arguments this wrapper does not know'],
  ]) {
    const r = runWrapper(p.wrapper, told, args);
    assert.equal(r.code, 126, `${told} ${args}: ${JSON.stringify(r)}`);
    assert.equal(r.out, '', `${told} ${args}: it ran something: ${r.out}`);
    assert.match(r.err, new RegExp(`${says}; nothing ran`), `${told} ${args}`);
  }
  // Started by a relative path, it can't name the host beside it: nothing runs.
  const r = spawnSync('./codex-code-mode-host', ['--listen', 'grpc+stdio://'], { cwd: dirname(p.wrapper), env: { [HOST_JAIL_ENV]: 'off' }, encoding: 'utf8' });
  assert.equal(r.status, 126, JSON.stringify(r));
  assert.match(r.stderr, /it was not started by its absolute path; nothing ran/);
});

test('the wrapper goes only into a package\'s layout, beside a real host, in place whole', () => {
  const p = fakePackage({ wrapper: false });
  assert.equal(installHostWrapper(p.codex), p.wrapper);
  assert.equal(readFileSync(p.wrapper, 'utf8'), CODE_MODE_HOST_WRAPPER);
  assert.equal(installHostWrapper(p.codex), p.wrapper, 'a second install leaves it as it is');
  assert.deepEqual(hostWrapperOf(p.codex), { wrapper: p.wrapper, host: p.host });
  const loose = fakePackage({ json: false, wrapper: false });
  assert.equal(hostWrapperOf(loose.codex), undefined);
  assert.throws(() => installHostWrapper(loose.codex), /in no package's layout/);
  const hostless = fakePackage({ wrapper: false, host: null });
  assert.throws(() => installHostWrapper(hostless.codex), /holds no codex-code-mode-host/);
});

const pinsOf = (p) => ({ version: CODEX_VERSION, sha256: sha(readFileSync(p.codex)), hostSha256: sha(readFileSync(p.host)) });
for (const [name, verify] of [['verifyCodexBinary', async (...args) => verifyCodexBinary(...args)], ['verifyCodexBinaryAsync', verifyCodexBinaryAsync]]) {
  test(`${name}: a package with the wrapper where Codex looks first passes, the pinned host in bin/ beside it`, async () => {
    const p = fakePackage();
    const result = await verify({ path: p.codex }, pinsOf(p));
    assert.ok(!(result instanceof Error), String(result));
  });

  test(`${name}: a wrapper changed by one byte, or the host it runs not the pinned build, or not there, is refused`, async () => {
    const changed = fakePackage();
    const pins = pinsOf(changed);
    writeFileSync(changed.wrapper, CODE_MODE_HOST_WRAPPER.replace('--threads 8192', '--threads 8191'));
    let result = await verify({ path: changed.codex }, pins);
    assert.ok(result instanceof CodexPinMismatch && result.pin === 'code_mode_host_sha256' && result.path === changed.wrapper, String(result));
    const other = fakePackage();
    result = await verify({ path: other.codex }, { ...pinsOf(other), hostSha256: sha('the pinned host') });
    assert.ok(result instanceof CodexPinMismatch && result.path === other.host, String(result));
    const gone = fakePackage();
    const gonePins = pinsOf(gone);
    rmSync(gone.host);
    result = await verify({ path: gone.codex }, gonePins);
    assert.ok(result instanceof CodexNotInstalled && result.message.includes(`runs ${gone.host}, which is not there`), String(result));
  });

  test(`${name}: the wrapper outside a package's layout is no host Codex runs, and is refused`, async () => {
    const p = fakePackage({ json: false, wrapper: false });
    copyFileSync(fakePackage().wrapper, p.wrapper);
    const result = await verify({ path: p.codex }, pinsOf(p));
    assert.ok(result instanceof CodexPinMismatch && result.path === p.wrapper, String(result));
  });
}

// The gate, on the pinned binary in a package's layout of its own.
const found = findCodex();
const real = found ? verifyCodexBinary(found) : new Error('no Codex installed for this platform');
const problem = real instanceof Error ? real.message : undefined;
const skip = problem && process.env.AGENTRUN_CODEX_REQUIRE_BINARY !== '1' ? problem : false;
const REAL_DIR = found ? dirname(found.path) : '';
const place = (from, to) => { try { linkSync(from, to); } catch { copyFileSync(from, to); } };

/** The pinned Codex and real host in a package's layout, with the wrapper when `wrapper`. */
function realPackage({ wrapper = true } = {}) {
  const pkg = join(ROOT, `real-${++n}`);
  for (const sub of ['bin', 'codex-resources', 'codex-path']) mkdirSync(join(pkg, sub), { recursive: true });
  copyFileSync(join(dirname(REAL_DIR), 'codex-package.json'), join(pkg, 'codex-package.json'));
  place(found.path, join(pkg, 'bin', 'codex'));
  place(join(REAL_DIR, HOST), join(pkg, 'bin', HOST));
  if (wrapper) installHostWrapper(join(pkg, 'bin', 'codex'));
  return join(pkg, 'bin', 'codex');
}

/** Makes the adapter and opens a session on `model` (and closes it), with the jail `jail`: the refusal's words (the
 *  adapter's or the session's) and the error, or undefined; what was logged; and whether the provider was asked anything. */
async function openWith(codex, jail, model = 'gpt-6-sol') {
  const logged = [];
  let asked = 0;
  const spec = { key: 'step:host-jail', label: 'jail', system: [], tools: [], context: 'fresh' };
  const store = memorySessionStore();
  try {
    const adapter = codexAdapter({ model, provider: { origin: 'https://provider.invalid', credential: () => 'not-a-secret-canary-1' }, sessionsDir: mkdtempSync(join(ROOT, 'box-')), fetch: async () => { asked += 1; throw new Error('no provider here'); }, binary: { path: codex }, codeModeHostJail: jail, log: (line) => logged.push(line) });
    const session = await adapter.open(spec, { writer: await store.open(spec.key), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: () => {} });
    await session.close();
    return { refused: undefined, logged, asked };
  } catch (error) {
    return { refused: String(error?.message ?? error), logged, asked, error };
  }
}

/** A refused code-mode session's error is typed and coded, so a run that ends on it reads as a harness install a
 *  runner has to fix (serve's failureOf: any *_NOT_INSTALLED code), not as an internal error. */
const typed = (r) => r.error instanceof CodexHostJailNotInstalled && r.error.code === 'CODEX_HOST_JAIL_NOT_INSTALLED' && r.error.name === 'CodexHostJailNotInstalled';

const words = (why) => `agentrun-harness-codex: codex-code-mode-host can't run here: this runner can't jail it (${why}), and a code-mode model's scripts run jailed or not at all. Nothing was run.`;

/** The adapter's line, under required, for a Codex the run user could change, logged once when it is made. */
const replaceable = (codex) => `codex: Codex at ${codex} runs no code-mode model here: the code-mode host's jail is required, and the run user could change Codex (`;

test('required, a Codex the run user could change: made, said once; a code-mode model\'s session refused in words; a classic model\'s opens, no jail named; misset refuses a code-mode session only', { skip, timeout: 120_000 }, async () => {
  const wrapped = realPackage();
  const uid = process.getuid();
  // This test's own package is the run user's: it could swap Codex, the wrapper or the host after the check.
  const code = await openWith(wrapped, { mode: 'required', binary: fakeJail() }, 'gpt-6-sol');
  assert.ok(code.refused?.startsWith("agentrun-harness-codex: codex-code-mode-host can't run here: this runner can't jail it (the run user could change Codex: "), code.refused);
  assert.ok(code.refused.includes(`is the run user's (uid ${uid})`) && code.refused.endsWith("and a code-mode model's scripts run jailed or not at all. Nothing was run."), code.refused);
  assert.ok(typed(code), `typed: ${code.error?.name} ${code.error?.code}`);
  assert.equal(code.asked, 0);
  assert.equal(code.logged.filter((line) => line.startsWith(replaceable(wrapped))).length, 1, JSON.stringify(code.logged));
  const classic = await openWith(wrapped, { mode: 'required', binary: fakeJail() }, 'gpt-5.5');
  assert.equal(classic.refused, undefined, classic.refused);
  assert.equal(classic.asked, 0);
  assert.equal(classic.logged.filter((line) => line.startsWith(replaceable(wrapped))).length, 1, JSON.stringify(classic.logged));
  // The classic session's Codex is told no jail and no host: its wrapper, if Codex ever ran it, would run nothing.
  assert.deepEqual(heldBackEnv(wrapped), { [HOST_JAIL_ENV]: 'unset' });
  const misset = await openWith(wrapped, { mode: 'misset', value: 'on' });
  assert.equal(misset.refused, words('AGENTRUN_SCRIPT_JAIL is "on", which is neither off nor required'));
  assert.ok(typed(misset), `typed: ${misset.error?.name} ${misset.error?.code}`);
});

/** Every process this test's process starts, by child_process, while `during` runs (given the list as it grows): the adapter's Codex (app-server, its
 *  catalog read, its state seed) is started through it and nothing else. */
async function startedDuring(during) {
  const names = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'];
  const real = Object.fromEntries(names.map((name) => [name, childProcess[name]]));
  const started = [];
  for (const name of names) {
    childProcess[name] = function (command, args, ...rest) {
      const options = Array.isArray(args) ? rest[0] : args;
      const told = [HOST_JAIL_ENV, HOST_PATH_ENV].filter((name) => options?.env?.[name] !== undefined).map((name) => `${name}=${options.env[name]}`);
      started.push([String(command), ...(Array.isArray(args) ? args.map(String) : []), ...told].join(' '));
      return real[name].call(this, command, args, ...rest);
    };
  }
  syncBuiltinESMExports();
  try {
    return { result: await during(started), started };
  } finally {
    Object.assign(childProcess, real);
    syncBuiltinESMExports();
  }
}

// Fail closed: under required, a Codex the run user could change starts nothing for a code-mode model's session, not
// unjailed, not on a retry: the session is refused at once, in its words, before Codex starts. Its classic model's
// session starts Codex's app-server told no jail ("unset"), and no jail. The adapter's own pin check ran Codex's
// --version when it was made, as this process (the run user), outside the count. The control: the same Codex with the
// jail off is counted, its --version when the adapter is made and its app-server when a session opens, so the count sees
// a start when there is one.
test('required, a Codex the run user could change: a code-mode session and its retry are refused at once and start nothing; a classic session starts Codex told no jail, and no jail', { skip, timeout: 60_000 }, async () => {
  const codex = realPackage();
  const pkg = dirname(dirname(codex));
  const jail = fakeJail();
  let asked = 0;
  const adapterOn = (codeModeHostJail, model = 'gpt-6-sol', at = codex) => codexAdapter({ model, provider: { origin: 'https://provider.invalid', credential: () => 'not-a-secret-canary-1' }, sessionsDir: mkdtempSync(join(ROOT, 'box-')), fetch: async () => { asked += 1; throw new Error('no provider here'); }, binary: { path: at }, codeModeHostJail });
  const spec = { key: 'step:fail-closed', label: 'fail closed', system: [], tools: [], context: 'fresh' };
  const io = async () => ({ writer: await memorySessionStore().open(spec.key), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: () => {} });
  const required = adapterOn({ mode: 'required', binary: jail });
  const refusedOf = async () => {
    try {
      const session = await required.open(spec, await io());
      await session.close();
      return undefined;
    } catch (error) {
      return String(error?.message ?? error);
    }
  };
  const t0 = performance.now();
  const { result: refused, started } = await startedDuring(async () => [await refusedOf(), await refusedOf()]);
  const took = performance.now() - t0;
  for (const why of refused) assert.ok(why?.includes(`can't run here: this runner can't jail it (the run user could change Codex: `) && why.endsWith('Nothing was run.'), why);
  assert.deepEqual(started, [], 'no process at all was started: no app-server, no host, no jail, on the first try or the retry');
  assert.ok(took < 2000, `both refused after ${Math.round(took)} ms`);
  assert.equal(asked, 0, 'the provider was never asked');
  const running = spawnSync('ps', ['--ppid', String(process.pid), '-o', 'args='], { encoding: 'utf8' }).stdout.split('\n').filter((line) => line.includes(pkg));
  assert.deepEqual(running, [], 'no Codex, host or jail of the package is running');
  // An opened session starts its Codex while its host writes the first message (adapter.ts, warm): held open until it has.
  const openUntilAppServer = async (adapter, seen, at = codex) => {
    const session = await adapter.open(spec, await io());
    for (const until = Date.now() + 15_000; Date.now() < until && !seen.some((line) => line.includes(`${at} app-server`)); ) await new Promise((resolve) => setTimeout(resolve, 50));
    await session.close();
  };
  const classicAdapter = adapterOn({ mode: 'required', binary: jail }, 'gpt-5.5');
  const classic = await startedDuring(async (seen) => openUntilAppServer(classicAdapter, seen));
  const appServer = classic.started.find((line) => line.includes(`${codex} app-server`));
  assert.ok(appServer, `the classic session's app-server is counted: ${JSON.stringify(classic.started)}`);
  assert.ok(appServer.includes(`${HOST_JAIL_ENV}=unset`) && !appServer.includes(`${HOST_PATH_ENV}=`), `told no jail and no host: ${appServer}`);
  assert.ok(!classic.started.some((line) => line.includes(jail)), `no jail started: ${JSON.stringify(classic.started)}`);
  // The control on a package of its own: the pin check keeps what it checked, so the same path would not run again.
  const fresh = realPackage();
  const control = await startedDuring(async (seen) => openUntilAppServer(adapterOn({ mode: 'off' }, 'gpt-6-sol', fresh), seen, fresh));
  assert.equal(control.started[0], `${fresh} --version`, `the jail off, the pin check's --version is counted first: ${JSON.stringify(control.started)}`);
  assert.ok(control.started.some((line) => line.includes(`${fresh} app-server`)), `the jail off, Codex's app-server is counted: ${JSON.stringify(control.started)}`);
});

// Codex, its wrapper, its real host and the jail laid out as root lays them out (CI's runas job, under
// /agentrun-codex): the session opens, the wrapper told the jail.
const trusted = found && process.env.AGENTRUN_SCRIPT_JAIL_PATH ? trustedCodex(found.path, process.env.AGENTRUN_SCRIPT_JAIL_PATH) : { why: 'no AGENTRUN_SCRIPT_JAIL_PATH' };
const skipTrusted = skip || (trusted.why && process.env.AGENTRUN_CODEX_REQUIRE_JAIL !== '1' ? trusted.why : false);
/** The same Codex as root lays it out, without the wrapper (CI: a hard-linked copy, AGENTRUN_CODEX_UNWRAPPED). */
const UNWRAPPED = process.env.AGENTRUN_CODEX_UNWRAPPED;
test('required, with Codex, its wrapper, its real host and the jail beyond the run user\'s reach, a code-mode model\'s session opens', { skip: skipTrusted, timeout: 120_000 }, async () => {
  assert.equal(trusted.why, undefined);
  const r = await openWith(found.path, { mode: 'required', binary: process.env.AGENTRUN_SCRIPT_JAIL_PATH });
  assert.equal(r.refused, undefined, r.refused);
});

test('required, with Codex beyond the run user\'s reach, a code-mode model\'s session without its wrapper or its jail is refused in words, nothing started', { skip: skipTrusted, timeout: 120_000 }, async () => {
  assert.equal(trusted.why, undefined);
  assert.ok(UNWRAPPED, 'AGENTRUN_CODEX_UNWRAPPED names the copy without the wrapper');
  const jail = process.env.AGENTRUN_SCRIPT_JAIL_PATH;
  for (const [codex, binary, why] of [
    [found.path, join(ROOT, 'no-such-jail'), `no jail at ${join(ROOT, 'no-such-jail')}`],
    [found.path, 'agentrun-jail', 'AGENTRUN_SCRIPT_JAIL_PATH "agentrun-jail" is not an absolute path'],
    [UNWRAPPED, jail, 'its wrapper is not at '],
  ]) {
    const { result: r, started } = await startedDuring(() => openWith(codex, { mode: 'required', binary }));
    assert.ok(r.refused?.startsWith(`agentrun-harness-codex: codex-code-mode-host can't run here: this runner can't jail it (${why}`), `${why}: ${r.refused}`);
    assert.ok(r.refused.endsWith('and a code-mode model\'s scripts run jailed or not at all. Nothing was run.'), r.refused);
    assert.ok(typed(r), `${why}: typed: ${r.error?.name} ${r.error?.code}`);
    assert.equal(r.asked, 0);
    assert.deepEqual(started.filter((line) => !line.endsWith(' --version')), [], `${why}: only the pin check's --version ran`);
  }
});

test('replaceableBy: a file of the run user\'s, or in a folder of its, can be changed; root\'s, in root\'s folders, can\'t; root changes any', () => {
  const uid = process.getuid();
  const mine = join(ROOT, 'mine.txt');
  writeFileSync(mine, 'x');
  assert.match(replaceableBy(mine, uid), /is the run user's \(uid \d+\)$/);
  assert.equal(replaceableBy('relative/path', uid), 'relative/path is not an absolute path');
  assert.equal(replaceableBy('/no-such-agentrun-file', uid), "/no-such-agentrun-file can't be read: ENOENT");
  assert.equal(replaceableBy('/bin/sh', 0), 'the run user is root, which can change any file');
  if (uid !== 0) assert.equal(replaceableBy('/bin/sh', uid), undefined, 'root\'s /bin/sh, through its link, in root\'s folders');
  // The walk goes link by link (a folder link mid-path, as /bin is on a merged /usr; a relative target, as sh's) and ends
  // at the real path, every link on the way among its entries.
  const walked = walkBeyond('/bin/sh', uid);
  assert.equal(walked.real, realpathSync('/bin/sh'), JSON.stringify(walked));
  for (const entry of ['/bin', '/bin/sh'].map((path) => realpathSync(dirname(path)) === dirname(path) ? path : join(realpathSync(dirname(path)), path.split('/').at(-1)))) assert.ok(walked.entries.includes(entry), `${entry} in ${JSON.stringify(walked.entries)}`);
  // A link of the run user's to root's /bin/sh is refused, naming the link.
  const relay = join(ROOT, 'relay-sh');
  symlinkSync('/bin/sh', relay);
  assert.match(replaceableBy(relay, uid), /is the run user's \(uid \d+\)/);
});

// CI's runas job lays out, as root, a folder anyone may write (0777) and a sticky one (1777), each with a file of
// root's, and a file of root's anyone may write (0666).
// CI's runas job lays out link chains to the jail (/agentrun-chain, root's): root's links through a link of the run
// user's (relay-jail, relay-folder: links it owns, in root's folder, so each is the one entry of the run user's on its
// chain), to the jail (jail-via-relay) or to its folder (jail-via-relay-folder); a root's link into a folder of the run
// user's (jail-via-run-folder, to a link under its home); root's all the way, a relative target (jail-root-relative) and
// a folder link mid-path (codex-folder); and a root's link (jail-swap) the row retargets, as an operator would, after
// the check, to a stand-in jail that leaves a mark.
const CHAIN = '/agentrun-chain';
const skipChain = skip || (!existsSync(CHAIN) && process.env.AGENTRUN_CODEX_REQUIRE_JAIL !== '1' ? `no ${CHAIN}: CI lays it out as root` : false);
const JAIL_REAL = '/agentrun-codex/agentrun-jail';

test('replaceableBy walks every link: one of the run user\'s on the way to the jail, or to a folder on its way, is refused in words naming it', { skip: skipChain }, () => {
  const uid = process.getuid();
  assert.equal(replaceableBy(`${CHAIN}/jail-via-relay`, uid), `${CHAIN}/relay-jail is the run user's (uid ${uid}), a link on the way to ${CHAIN}/jail-via-relay`);
  assert.equal(replaceableBy(`${CHAIN}/jail-via-relay-folder`, uid), `${CHAIN}/relay-folder is the run user's (uid ${uid}), a link on the way to ${CHAIN}/jail-via-relay-folder`);
  assert.equal(trusted.why, undefined);
  const verdict = hostJailFor(trusted.codex, { mode: 'required', binary: `${CHAIN}/jail-via-relay` }, true, uid);
  assert.ok(verdict.refused?.includes(`the run user could change the jail after its check: ${CHAIN}/relay-jail is the run user's (uid ${uid}), a link on the way to`), JSON.stringify(verdict));
});

test('replaceableBy: a root\'s link into a folder of the run user\'s is refused in words naming that folder, before any link in it', { skip: skipChain }, () => {
  const uid = process.getuid();
  const why = replaceableBy(`${CHAIN}/jail-via-run-folder`, uid) ?? '';
  const folder = /^(\S+) is the run user's \(uid \d+\)$/.exec(why)?.[1];
  assert.ok(folder, why);
  assert.ok(lstatSync(folder).isDirectory() && (process.env.RUNNER_TEMP ?? '').startsWith(`${folder}/`), `${folder}: a folder above the run's $RUNNER_TEMP, where the link is`);
});

test('a chain of root\'s links, a relative target and a folder link on the way, passes, and Codex is told the resolved jail and host, not the names', { skip: skipChain }, () => {
  const uid = process.getuid();
  for (const named of [`${CHAIN}/jail-root`, `${CHAIN}/jail-root-relative`, `${CHAIN}/codex-folder/agentrun-jail`]) assert.equal(replaceableBy(named, uid), undefined, named);
  assert.equal(trusted.why, undefined);
  const verdict = hostJailFor(trusted.codex, { mode: 'required', binary: `${CHAIN}/jail-root-relative` }, true, uid);
  assert.deepEqual(verdict.env, { [HOST_JAIL_ENV]: JAIL_REAL, AGENTRUN_CODE_MODE_HOST_PATH: trusted.real }, JSON.stringify(verdict));
});

test('the wrapper execs the jail and the host as they were checked: a link retargeted after the check is never followed', { skip: skipChain || (spawnSync('sudo', ['-n', 'true']).status !== 0 && 'retargets a root\'s link: CI only, with sudo'), timeout: 60_000 }, async () => {
  const uid = process.getuid();
  const swap = `${CHAIN}/jail-swap`;
  const mark = '/tmp/agentrun-chain-stand-in-ran';
  rmSync(mark, { force: true });
  assert.equal(trusted.why, undefined);
  const verdict = hostJailFor(trusted.codex, { mode: 'required', binary: swap }, true, uid);
  assert.equal(verdict.refused, undefined, verdict.refused);
  const retarget = (to) => assert.equal(spawnSync('sudo', ['-n', 'ln', '-sfn', to, swap]).status, 0, `retarget ${swap} to ${to}`);
  retarget(`${CHAIN}/stand-in-jail`);
  let child;
  try {
    // Codex starts its host as the wrapper, by its absolute path, with the environment the adapter gave Codex.
    child = childProcess.spawn(trusted.wrapper, ['--listen', 'grpc+stdio://'], { env: { PATH: process.env.PATH, ...verdict.env }, stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
    const settled = await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve('running'), 2_000))]);
    assert.equal(existsSync(mark), false, 'the stand-in the name now points to never ran');
    assert.equal(settled, 'running', `the host runs under the checked jail (exit ${settled}): ${stderr}`);
    assert.equal(realpathSync(`/proc/${child.pid}/exe`), trusted.real, 'the checked real host, exec\'d by the checked jail');
  } finally {
    child?.kill('SIGKILL');
    retarget(JAIL_REAL);
    rmSync(mark, { force: true });
  }
});

const ROWS = '/agentrun-trust-rows';
test('replaceableBy: root\'s file in a folder the run user may write can be changed; in a sticky one, not; root\'s file it may write, can', { skip: !existsSync(ROWS) && process.env.AGENTRUN_CODEX_REQUIRE_JAIL !== '1' ? `no ${ROWS}: CI lays it out as root` : false }, () => {
  const uid = process.getuid();
  assert.equal(replaceableBy(`${ROWS}/open/file`, uid), `${ROWS}/open is writable by the run user (uid ${uid})`);
  assert.equal(replaceableBy(`${ROWS}/sticky/file`, uid), undefined);
  assert.equal(replaceableBy(`${ROWS}/world-writable`, uid), `${ROWS}/world-writable is writable by the run user (uid ${uid})`);
});

test('required, with Codex beyond the run user\'s reach, a classic model\'s session opens whatever the wrapper and the jail: Codex starts no host for it', { skip: skipTrusted, timeout: 120_000 }, async () => {
  assert.ok(UNWRAPPED, 'AGENTRUN_CODEX_UNWRAPPED names the copy without the wrapper');
  for (const codex of [found.path, UNWRAPPED]) {
    const r = await openWith(codex, { mode: 'required', binary: join(ROOT, 'no-such-jail') }, 'gpt-5.5');
    assert.equal(r.refused, undefined, r.refused);
  }
});

test('off, a code-mode model\'s session opens, and the adapter says once that its host runs unjailed', { skip, timeout: 120_000 }, async () => {
  const codex = realPackage();
  const r = await openWith(codex, { mode: 'off' });
  assert.equal(r.refused, undefined, r.refused);
  assert.deepEqual(r.logged.filter((line) => line.includes('unjailed')), ['codex: the code-mode host runs unjailed: AGENTRUN_SCRIPT_JAIL is off']);
  const classic = await openWith(codex, { mode: 'off' }, 'gpt-5.5');
  assert.deepEqual(classic.logged.filter((line) => line.includes('unjailed')), [], 'a classic model runs no host');
});

test('the adapter reads the setting from its process\'s environment when it is given none', { skip: skip || (process.env.AGENTRUN_SCRIPT_JAIL ? 'this process sets AGENTRUN_SCRIPT_JAIL' : false), timeout: 120_000 }, async () => {
  const codex = realPackage({ wrapper: false });
  process.env.AGENTRUN_SCRIPT_JAIL = 'required';
  process.env.AGENTRUN_SCRIPT_JAIL_PATH = fakeJail();
  try {
    const r = await openWith(codex, undefined);
    assert.ok(r.refused?.includes("can't run here: this runner can't jail it (the run user could change Codex: "), r.refused);
    assert.ok(r.logged.some((line) => line.startsWith(replaceable(codex))), JSON.stringify(r.logged));
  } finally {
    delete process.env.AGENTRUN_SCRIPT_JAIL;
    delete process.env.AGENTRUN_SCRIPT_JAIL_PATH;
  }
});

// A run walled in a namespace of its own (a runner's wall: a tmpfs root of the run's uid, the folders it made on the
// way to what it binds in, root's files bound read-only beneath, the tmpfs remounted read-only, every capability dropped
// and no_new_privs) owns its / and those folders, and can change none of them.
const WALL_STATUS = 'Name:\tnode\nUid:\t1001\t1001\t1001\t1001\nCapInh:\t0000000000000000\nCapPrm:\t0000000000000000\nCapEff:\t0000000000000000\nCapBnd:\t0000000000000000\nCapAmb:\t0000000000000000\nNoNewPrivs:\t1\n';
const WALL_MOUNTS = [
  '812 811 0:45 / / ro,nosuid,nodev,relatime - tmpfs tmpfs rw,mode=755,uid=1001,gid=1001',
  '813 812 0:23 /opt/harnesses /opt/harnesses ro,nosuid,nodev,relatime master:9 - overlay overlay rw,lowerdir=/l',
  '814 812 0:46 / /tmp rw,nosuid,nodev,relatime - tmpfs tmpfs rw,mode=1777',
  '',
].join('\n');
/** glibc's makedev, as Node's bigint lstat gives st_dev. */
const devOf = (major, minor) => ((BigInt(major) & 0xfffff000n) << 32n) | ((BigInt(major) & 0xfffn) << 8n) | ((BigInt(minor) & 0xffffff00n) << 12n) | (BigInt(minor) & 0xffn);

test('heldReadOnly: a file system mounted only read-only, in a process with no capability and no_new_privs, is beyond its reach; any rw mount of it, a capability or new privileges, and it is not', () => {
  assert.equal(heldReadOnly(devOf(0, 45), WALL_MOUNTS, WALL_STATUS), true, "the wall's read-only root");
  assert.equal(heldReadOnly(devOf(0, 23), WALL_MOUNTS, WALL_STATUS), true, 'a read-only bind');
  assert.equal(heldReadOnly(devOf(0, 46), WALL_MOUNTS, WALL_STATUS), false, "the wall's /tmp, read-write");
  assert.equal(heldReadOnly(devOf(0, 99), WALL_MOUNTS, WALL_STATUS), false, 'a file system no mount names');
  assert.equal(heldReadOnly(devOf(0, 45), `${WALL_MOUNTS}900 812 0:45 / /again rw,relatime - tmpfs tmpfs rw\n`, WALL_STATUS), false, 'the same file system read-write at another path');
  for (const [name, value] of [['CapPrm', '0000000000200000'], ['CapEff', '0000000000200000'], ['CapAmb', '0000000000000001'], ['NoNewPrivs', '0']]) {
    const status = WALL_STATUS.replace(new RegExp(`^${name}:\\t\\S+$`, 'm'), `${name}:\t${value}`);
    assert.notEqual(status, WALL_STATUS);
    assert.equal(heldReadOnly(devOf(0, 45), WALL_MOUNTS, status), false, `${name} ${value}`);
  }
  assert.equal(heldReadOnly(devOf(0, 45), WALL_MOUNTS, WALL_STATUS.replace(/^NoNewPrivs:.*\n/m, '')), false, 'a status that says nothing of no_new_privs');
  assert.equal(heldReadOnly(devOf(0, 45), WALL_MOUNTS, ''), false, 'no status');
});

test("heldReadOnly reads a device number as lstat gives it: this process's / is in its own mountinfo", { skip: process.platform !== 'linux' && 'mountinfo is Linux\'s' }, () => {
  // Every mount made read-only in the copy, so a match is the device number's alone, whatever its major and minor.
  const own = readFileSync('/proc/self/mountinfo', 'utf8').split('\n').map((line) => line.split(' ').map((field, i) => (i === 5 ? field.replace(/^rw\b/, 'ro') : field)).join(' ')).join('\n');
  assert.equal(heldReadOnly(lstatSync('/', { bigint: true }).dev, own, WALL_STATUS), true, "/'s device number names its mount");
});

// CI lays a walled run's layout out as root (.github/workflows/ci.yml): /agentrun-wall, a tmpfs of the run user's with a
// folder of its own on the way to root's Codex package bound read-only, the tmpfs remounted read-only; /agentrun-wall-rw,
// the same left read-write.
const WALL = '/agentrun-wall';
const skipWall = !existsSync(`${WALL}/opt`) && process.env.AGENTRUN_CODEX_REQUIRE_JAIL !== '1' ? `no ${WALL}: CI lays it out as root` : false;

test("walkBeyond in a walled run's layout: its own read-only / and folders pass under no_new_privs; without it, or read-write, they're refused", { skip: skipWall }, () => {
  const walked = (path, noNewPrivs) => {
    const script = `import { walkBeyond } from ${JSON.stringify(new URL('../dist/host-jail.js', import.meta.url).href)}; console.log(JSON.stringify(walkBeyond(process.env.AGENTRUN_WALKED)))`;
    const argv = ['--input-type=module', '-e', script];
    const options = { encoding: 'utf8', env: { ...process.env, AGENTRUN_WALKED: path } };
    const child = noNewPrivs ? spawnSync('setpriv', ['--no-new-privs', process.execPath, ...argv], options) : spawnSync(process.execPath, argv, options);
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  };
  const uid = process.getuid();
  const codex = `${WALL}/opt/pkg/bin/codex`;
  assert.equal(lstatSync(WALL).uid, uid, "the wall's root is the run user's");
  assert.deepEqual(walked(codex, true).why, undefined, JSON.stringify(walked(codex, true)));
  assert.equal(walked(codex, false).why, `${WALL} is the run user's (uid ${uid})`, 'new privileges could remount it');
  assert.equal(walked(`${WALL}-rw/opt/pkg/bin/codex`, true).why, `${WALL}-rw is the run user's (uid ${uid})`, 'read-write');
});
