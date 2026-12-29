// With the built-ins off, Codex's own apply_patch is offered to no model. Code mode (`code_mode_host`) lists it as a nested
// tool of `exec` though it has no environment to run in: every call failed "No usable execution environment is available"
// (15 dead calls in 7 of 29 benchmark runs), and Codex 0.164 has no feature that removes it. Its model catalog's
// `apply_patch_tool_type` does: the session's machine hands Codex its own bundled catalog (`codex debug models --bundled`)
// with that one field null for every model (`model_catalog_json`). developer-messages.test.mjs checks the pinned binary,
// through the adapter, offers none. A binary that gives no catalog is never silent: the machine's notes say why.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { processAlive } from '@parcha/agentrun-kernel/host';
import { MODEL_CATALOG_FILE, patchlessCatalog, withDefaultsAsBefore, withoutApplyPatch } from '../dist/catalog.js';
import { checkConfig } from '../dist/config.js';
import { localMachine } from '../dist/host/machine.js';
import { CODEX_ROUTES, gatewayHandler } from '../dist/host/process.js';

const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-catalog-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
let n = 0;
const scratch = () => mkdtempSync(join(ROOT, `t${n++}-`));

const entry = (slug, extra = {}) => ({ slug, display_name: slug, apply_patch_tool_type: 'freeform', shell_type: 'unified_exec', tool_mode: 'code_mode_only', ...extra });
const dirs = { home: '/vm/home', tmp: '/vm/tmp', own: '/vm/cache/codex-catalog' };

test("Codex's bundled catalog without apply_patch: that one field null on every model, everything else as Codex ships it", () => {
  const bundled = { models: [entry('gpt-6-luna', { context_window: 272000 }), entry('gpt-6.1-terra', { tool_mode: null })], etag: 'kept' };
  const out = JSON.parse(withoutApplyPatch(JSON.stringify(bundled, null, 2)));
  assert.deepEqual(out, { models: bundled.models.map((m) => ({ ...m, apply_patch_tool_type: null })), etag: 'kept' });
  // Not a catalog: no override, Codex's own catalog stands.
  for (const text of ['', 'usage: codex …', '{}', '{"models":[]}', '{"models":[{"display_name":"x"}]}', '[1]']) assert.equal(withoutApplyPatch(text), undefined, text);
});

test("a model people ran before Codex's catalog listed it keeps what it ran with (the provider's effort and verbosity, summaries on): no other model's defaults change", () => {
  const defaults = { default_reasoning_level: 'low', default_verbosity: 'low', default_reasoning_summary: 'none' };
  const out = JSON.parse(withoutApplyPatch(JSON.stringify({ models: [entry('gpt-6.3-astra', defaults), entry('gpt-6.2-astra', defaults)] })));
  assert.deepEqual(out.models, [
    entry('gpt-6.3-astra', { ...defaults, apply_patch_tool_type: null, default_reasoning_level: null, default_verbosity: null, default_reasoning_summary: 'auto' }),
    entry('gpt-6.2-astra', { ...defaults, apply_patch_tool_type: null }),
  ]);
  const terminal = JSON.parse(withDefaultsAsBefore(JSON.stringify({ models: [entry('gpt-6.3-astra', defaults), entry('gpt-6.2-astra', defaults)] })));
  assert.deepEqual(terminal.models, [entry('gpt-6.3-astra', { ...defaults, default_reasoning_level: null, default_verbosity: null, default_reasoning_summary: 'auto' }), entry('gpt-6.2-astra', defaults)], 'the terminal session keeps apply_patch');
});

/** A spawn whose Codex prints `stdout` and exits `code`: each start it was asked for. */
function codex(stdout, code = 0) {
  const spawned = [];
  const spawn = async (options) => {
    spawned.push(options);
    return {
      end() {},
      kill() {},
      async *lines() {
        yield* stdout.split('\n');
      },
      exited: Promise.resolve({ code, signal: null }),
      stderrTail: () => (code ? 'error: unknown subcommand' : ''),
    };
  };
  return { spawn, spawned };
}

test("the catalog is read from the session's own binary, in a CODEX_HOME of its own, once per binary; the config key is the harness's", async () => {
  assert.equal(MODEL_CATALOG_FILE, 'model-catalog.json');
  const bundled = JSON.stringify({ models: [entry('gpt-6-luna'), entry('gpt-6-sol')] }, null, 2);
  const c = codex(bundled);
  const bin = { command: '/opt/codex-a' };
  const read = await patchlessCatalog(c.spawn, bin, dirs, new AbortController().signal);
  assert.deepEqual(c.spawned.map((s) => [s.command, ...s.args]), [['/opt/codex-a', 'debug', 'models', '--bundled']]);
  assert.deepEqual([c.spawned[0].env.CODEX_HOME, c.spawned[0].cwd], ['/vm/cache/codex-catalog', '/vm/cache/codex-catalog'], "not the session's CODEX_HOME");
  assert.equal(read.why, undefined);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(read.bytes)).models.map((x) => [x.slug, x.apply_patch_tool_type]), [['gpt-6-luna', null], ['gpt-6-sol', null]]);
  // The same binary again: its catalog, not a second read.
  assert.equal((await patchlessCatalog(c.spawn, bin, dirs, new AbortController().signal)).bytes, read.bytes);
  assert.equal(c.spawned.length, 1);
  assert.throws(() => checkConfig({ model_catalog_json: '/tmp/mine.json' }), /config\.model_catalog_json is set by the harness/);
});

test("a binary that gives no catalog gives a reason instead, never silence; it is not remembered, so the next drive tries again", async () => {
  const c = codex('usage: codex app-server --stdio', 2);
  const read = await patchlessCatalog(c.spawn, { command: '/opt/codex-b' }, dirs, new AbortController().signal);
  assert.equal(read.bytes, undefined);
  assert.match(read.why, /^Codex's own apply_patch stays listed: its bundled model catalog could not be read \(exit code 2: error: unknown subcommand\)/);
  await patchlessCatalog(c.spawn, { command: '/opt/codex-b' }, dirs, new AbortController().signal);
  assert.equal(c.spawned.length, 2);
});

const route = { routes: CODEX_ROUTES, models: { model: 'luna-test' }, credential: () => 'provider-secret', target: 'https://provider.invalid' };
const hooks = { beforeRequest: async () => {}, afterRequest: async () => {} };
/** A stand-in binary in `dir`: `script` is its shell body. */
const binaryIn = (dir, script) => {
  const path = join(dir, 'codex-stub');
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
  return path;
};

test("on the machine: a binary that fails --bundled leaves Codex's catalog and config alone, and the machine's notes say why", async () => {
  const dir = scratch();
  const command = binaryIn(dir, 'echo "error: unexpected argument --bundled" >&2; exit 2');
  const machine = await localMachine({ dir: join(dir, 'session'), env: { PATH: process.env.PATH }, proxy: { hooks, tools: [] }, catalog: { command } })({ ctx: { runId: 'r1' }, model: gatewayHandler(route) });
  try {
    assert.equal(machine.notes.length, 1, JSON.stringify(machine.notes));
    assert.match(machine.notes[0], /^Codex's own apply_patch stays listed: its bundled model catalog could not be read \(exit code 2: error: unexpected argument --bundled\)/);
    assert.match(machine.notes[0], /no environment to run in/);
    const config = { features: {} };
    machine.configure?.(config);
    assert.equal(config.model_catalog_json, undefined);
    assert.equal(existsSync(join(machine.dirs['codex-home'], MODEL_CATALOG_FILE)), false);
  } finally {
    await machine.close();
  }
});

test("on the machine: a binary that gives its catalog has no note, and Codex's config names the catalog in codex-home", async () => {
  const dir = scratch();
  const catalog = join(dir, 'bundled.json');
  writeFileSync(catalog, JSON.stringify({ models: [entry('luna-test')] }, null, 2));
  const command = binaryIn(dir, `[ "$1 $2 $3" = "debug models --bundled" ] || exit 9; cat '${catalog}'`);
  const machine = await localMachine({ dir: join(dir, 'session'), env: { PATH: process.env.PATH }, proxy: { hooks, tools: [] }, catalog: { command } })({ ctx: { runId: 'r2' }, model: gatewayHandler(route) });
  try {
    assert.deepEqual(machine.notes, []);
    const config = { features: {} };
    machine.configure?.(config);
    assert.equal(config.model_catalog_json, join(machine.dirs['codex-home'], MODEL_CATALOG_FILE));
    assert.deepEqual(JSON.parse(readFileSync(config.model_catalog_json, 'utf8')).models.map((m) => m.apply_patch_tool_type), [null]);
  } finally {
    await machine.close();
  }
});

test("on the machine: the session's model proxy starts while the catalog is read, not after it", async () => {
  const dir = scratch();
  const catalog = join(dir, 'bundled.json');
  writeFileSync(catalog, JSON.stringify({ models: [entry('luna-test')] }, null, 2));
  const reading = join(dir, 'reading');
  const go = join(dir, 'go');
  // The dump says it started, then holds until the test lets it go (at most 20 s): on a loaded host the proxy may take
  // seconds to listen, and it is given all of them.
  const command = binaryIn(dir, `touch '${reading}'; i=0; while [ ! -e '${go}' ] && [ $i -lt 400 ]; do sleep 0.05; i=$((i+1)); done; cat '${catalog}'`);
  const listening = () => process.getActiveResourcesInfo().filter((kind) => kind === 'TCPServerWrap').length;
  // An earlier test's proxy may still be closing: a count taken beside it would see that one go as this one comes.
  for (const end = Date.now() + 10_000; listening() > 0; await new Promise((resolve) => setTimeout(resolve, 20))) assert.ok(Date.now() < end, "no earlier test's server is left");
  const before = listening();
  const acquired = localMachine({ dir: join(dir, 'session'), env: { PATH: process.env.PATH }, proxy: { hooks, tools: [] }, catalog: { command } })({ ctx: { runId: 'r3' }, model: gatewayHandler(route) });
  let started = false;
  try {
    for (const end = Date.now() + 10_000; !existsSync(reading); await new Promise((resolve) => setTimeout(resolve, 20))) assert.ok(Date.now() < end, 'the catalog read starts');
    for (const end = Date.now() + 15_000; !started && Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 20))) started = listening() > before;
  } finally {
    writeFileSync(go, '');
  }
  const machine = await acquired;
  try {
    assert.ok(started, 'the model proxy listened while the catalog was read');
    assert.deepEqual(machine.notes, []);
    assert.deepEqual(JSON.parse(readFileSync(join(machine.dirs['codex-home'], MODEL_CATALOG_FILE), 'utf8')).models.map((m) => m.apply_patch_tool_type), [null]);
  } finally {
    await machine.close();
  }
});

test("on the machine: a catalog that can't be written into codex-home fails the acquire with the model proxy closed", async () => {
  const dir = scratch();
  const session = join(dir, 'session');
  const catalog = join(dir, 'bundled.json');
  writeFileSync(catalog, JSON.stringify({ models: [entry('luna-test')] }, null, 2));
  // The dump makes a directory where the machine writes the catalog, so the write fails after the proxy started.
  const command = binaryIn(dir, `mkdir -p '${join(session, 'codex-home', MODEL_CATALOG_FILE)}'; cat '${catalog}'`);
  const listening = () => process.getActiveResourcesInfo().filter((kind) => kind === 'TCPServerWrap').length;
  for (const end = Date.now() + 10_000; listening() > 0; await new Promise((resolve) => setTimeout(resolve, 20))) assert.ok(Date.now() < end, "no earlier test's server is left");
  const acquired = localMachine({ dir: session, env: { PATH: process.env.PATH }, proxy: { hooks, tools: [] }, catalog: { command } })({ ctx: { runId: 'r4' }, model: gatewayHandler(route) });
  const machine = await acquired.then((m) => m, (err) => err);
  if (!(machine instanceof Error)) await machine.close();
  assert.ok(machine instanceof Error, 'the acquire fails');
  assert.match(machine.message, /EISDIR|illegal operation on a directory/);
  // The server's handle goes a moment after its close returns: a proxy left open never goes.
  for (const end = Date.now() + 5_000; listening() > 0 && Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 20)));
  assert.equal(listening(), 0, 'the model proxy is closed when the acquire fails');
});

test("a catalog that can't be read is said with the binary's name only: no host path, and no CODEX_HOME of its own", async () => {
  const bin = { command: '/opt/secret-place/bin/codex-b' };
  // It doesn't start: the spawn's error names the binary by its full path.
  const notStarted = await patchlessCatalog(async () => { throw new Error('spawn /opt/secret-place/bin/codex-b ENOENT'); }, bin, dirs, new AbortController().signal);
  assert.match(notStarted.why ?? '', /codex-b/, `it names the binary: ${notStarted.why}`);
  assert.doesNotMatch(notStarted.why ?? '', /\/opt\/secret-place/, `no host path: ${notStarted.why}`);
  // It fails: its stderr names its own CODEX_HOME.
  const spawn = async () => ({ end() {}, kill() {}, async *lines() {}, exited: Promise.resolve({ code: 2, signal: null }), stderrTail: () => `error: cannot write ${dirs.own}/models.json under ${dirs.home}` });
  const failed = await patchlessCatalog(spawn, { command: '/opt/secret-place/bin/codex-c' }, dirs, new AbortController().signal);
  assert.match(failed.why ?? '', /exit code 2/, `it says how it failed: ${failed.why}`);
  for (const path of [dirs.own, dirs.home, '/opt/secret-place']) assert.ok(!(failed.why ?? '').includes(path), `no ${path} in: ${failed.why}`);
});

test("on the machine: a drive stopped while the catalog is read fails the acquire in the stop's words, and leaves no rejection unhandled while the proxy starts", async () => {
  const dir = scratch();
  const pidFile = join(dir, 'catalog.pid');
  const command = binaryIn(dir, `echo $$ > ${JSON.stringify(pidFile)}; exec sleep 5`);
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  // The model proxy's listen held until the read has failed: the read's failure comes before acquire awaits it, in
  // that order every time.
  const listen = Server.prototype.listen;
  let open;
  const gate = new Promise((resolve) => (open = resolve));
  Server.prototype.listen = function (...args) {
    void gate.then(() => listen.apply(this, args));
    return this;
  };
  try {
    const stop = new AbortController();
    const acquired = localMachine({ dir: join(dir, 'session'), env: { PATH: process.env.PATH }, proxy: { hooks, tools: [] }, catalog: { command } })({ ctx: { runId: 'r5', signal: stop.signal }, model: gatewayHandler(route) });
    void acquired.catch(() => {});
    let pid;
    for (let i = 0; i < 1_000 && !(pid = existsSync(pidFile) && Number(readFileSync(pidFile, 'utf8'))); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(pid, 'the catalog read never started');
    stop.abort(new Error('the drive stopped'));
    for (let i = 0; i < 1_000 && processAlive(pid); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(processAlive(pid), false, "the read's process outlived the stop");
    // The read has failed by now; a rejection with no handler is reported once the turn it was made in has passed.
    await new Promise((resolve) => setTimeout(resolve, 100));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(unhandled.map((reason) => String(reason?.message ?? reason)), [], "the catalog read's failure was left unhandled while the proxy started: a host that runs with --unhandled-rejections=throw (node's default) dies of it");
    open();
    await assert.rejects(acquired, /the drive stopped/);
  } finally {
    open();
    Server.prototype.listen = listen;
    process.off('unhandledRejection', onUnhandled);
  }
});
