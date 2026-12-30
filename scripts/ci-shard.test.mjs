// ci-shard's time limits, on a made-up repository: a test that never settles fails by its --test-timeout, named, and a suite
// that never exits is killed at the shard's limit with everything it started, the shard failing with a line that names it.
// A suite that fails says how: its exit status, or the signal that ended it.
// A script of a shape ci-shard does not know fails the shard before anything runs. A cancel that reaches ci-shard stops its
// suite the same way the limit does. On a pull request (CI_AFFECTED_BASE) an affected pool runs only what the changes reach,
// and a selection that cannot be worked out fails the shard rather than running a different plan.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const script = fileURLToPath(new URL('./ci-shard.mjs', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'ci-shard-'));
after(() => rmSync(scratch, { recursive: true, force: true }));
const write = (path, value) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value)); };
// Unref'd: a wait that loses a race does not hold this file's process.
const sleep = (ms, value) => new Promise((resolve) => { setTimeout(resolve, ms, value).unref(); });
// Linux's state letter for `pid` from /proc (Z: exited, not yet reaped); undefined where there is no entry to read (no /proc,
// or the process was reaped meanwhile).
const state = (pid) => { try { return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1)[0]; } catch { return undefined; } };
// The pid `file` holds once it holds a whole one, else null: a file read while it is being written can be empty.
const pidIn = (file) => {
  try { const text = readFileSync(file, 'utf8'); return /^\d+$/.test(text) ? Number(text) : null; } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
};
// `pid`, once it is sure to name one other process: 0 or a negative pid signals a whole process group (this file's runner's
// among them), 1 is init. Anything else fails the test and is never signalled.
const killable = (pid) => {
  assert.ok(Number.isInteger(pid) && pid > 1 && pid !== process.pid, `refusing to signal pid ${pid}: it does not name one other process`);
  return pid;
};
// Whether `pid` has ended within 5 s, asked every 50 ms. A killed process whose parent died first is reparented and can still
// answer kill(pid, 0) for a moment, while it exits or as a zombie until it is reaped.
const ended = async (pid) => {
  for (const until = Date.now() + 5_000; ; await delay(50)) {
    try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') return true; throw error; }
    if (state(pid) === 'Z') return true;
    if (Date.now() >= until) return false;
  }
};

// A repository ci-shard can read: one workspace, stall, whose test runs packages/stall/test/*.test.mjs (or `stallScript`),
// and the root's test:release, which passes, in one pool of one shard. Shard any-1 runs stall's test, then test:release.
const repo = (name, files, stallScript = "node --test 'test/*.test.mjs'") => {
  const root = join(scratch, name);
  write(join(root, 'package.json'), { name, private: true, workspaces: ['packages/*'], scripts: { 'test:release': "node --test 'release/*.test.mjs'" } });
  write(join(root, 'scripts/ci-shards.json'), { rootSuites: ['test:release'], pools: { any: { shards: 1 } } });
  write(join(root, 'release/ok.test.mjs'), "import test from 'node:test'; test('passes', () => {});");
  write(join(root, 'packages/stall/package.json'), { name: 'stall', scripts: { test: stallScript } });
  for (const [path, text] of Object.entries(files)) write(join(root, 'packages/stall', path), text);
  return root;
};

// ci-shard started in a process group of its own. `closed` settles with its exit status once it and every process holding its
// output have ended. At the test's end a run still going gets SIGTERM, which ci-shard passes on to its suite's own group
// (SIGKILL to what is left after its grace); then SIGKILL to ci-shard's group, and this file lets go of the pipes, so a suite
// that outlived all that cannot hold this file's process.
const start = (t, root, name, env) => {
  // A run of its own, not one nested in this file's (node --test skips a run it finds inside another). CI_AFFECTED_BASE comes
  // from `env` alone: a pull request's CI sets it for the shard that runs this file, and a test that passes none means none.
  const { NODE_TEST_CONTEXT: _nested, CI_AFFECTED_BASE: _base, CI_ANY_PLAN: _plan, GITHUB_OUTPUT: _output, ...outer } = process.env;
  const run = spawn(process.execPath, [script, name], { cwd: root, env: { ...outer, npm_config_update_notifier: 'false', ...env }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let output = '';
  run.stdout.on('data', (chunk) => { output += chunk; });
  run.stderr.on('data', (chunk) => { output += chunk; });
  const closed = new Promise((resolve) => run.on('close', resolve));
  t.after(async () => {
    try { process.kill(run.pid, 'SIGTERM'); } catch { /* gone */ }
    await Promise.race([closed, sleep(20_000)]);
    try { process.kill(-run.pid, 'SIGKILL'); } catch { /* gone */ }
    run.stdout.destroy();
    run.stderr.destroy();
  });
  return { pid: run.pid, closed, output: () => output };
};

// The shard's run to its end, or to 60 s.
const shard = async (t, root, name, env) => {
  const started = Date.now();
  const run = start(t, root, name, env);
  const status = await Promise.race([run.closed, sleep(60_000, 'still running')]);
  return { status, output: run.output(), seconds: (Date.now() - started) / 1000 };
};

const major = Number(process.versions.node.split('.')[0]);

test('a test that never settles fails by --test-timeout, named in the shard\'s log, before the shard\'s limit', { timeout: 90_000 }, async (t) => {
  const root = repo('hang', {
    'test/hang.test.mjs': `
      import test from 'node:test';
      test('a test that never settles', (t) => new Promise(() => {
        const timer = setInterval(() => {}, 1000);
        t.signal.addEventListener('abort', () => clearInterval(timer));
      }));
    `,
  });
  const { status, output, seconds } = await shard(t, root, 'any-1', { CI_SHARD_TEST_TIMEOUT_MS: '1000', CI_SHARD_TIMEOUT_MS: '30000' });
  assert.equal(status, 1, output);
  assert.match(output, /test timed out after 1000ms/, output);
  // Node 24 applies --test-timeout to each test; Node 22 to each test file, so there the file is the name the log gives.
  assert.match(output, major >= 24 ? /✖ a test that never settles/ : /not ok \d+ - test\/hang\.test\.mjs/, output);
  assert.match(output, /^failed: npm exec -w stall -c "node --test --test-timeout=1000 test\/hang\.test\.mjs"$/m, output);
  assert.match(output, /^::error::ci-shard: npm exec -w stall -c "node --test --test-timeout=1000 test\/hang\.test\.mjs" exited with status 1$/m, output);
  assert.doesNotMatch(output, /the shard's [\d.]+-minute limit/, 'the shard\'s limit did not fire');
  // Its time against its model, failed or not: how a stale scripts/ci-timings.json shows in the log.
  assert.match(output, /^ci-shard: any-1 ran \d+ s, modelled \d+ s$/m, output);
  assert.ok(seconds < 25, `${seconds} s`);
});

test("AGENTRUN_TEST_RESULTS keeps each node --test suite's results by name, and a file that exits with 0 before its last test fails the shard", { timeout: 90_000 }, async (t) => {
  const root = repo('kept', {
    'test/cut.test.mjs': "import test from 'node:test'; test('ran', () => { console.log('planted-line'); }); test('leaves', async () => { await new Promise((r) => setTimeout(r, 50)); process.exit(0); }); test('never ran', () => {});",
    'test/whole.test.mjs': "import test from 'node:test'; test('is whole', () => {}); test('has no folder of its own', () => { if (process.env.AGENTRUN_TEST_RESULTS) throw new Error('it has'); });",
  });
  const kept = join(scratch, 'kept-results');
  const { status, output } = await shard(t, root, 'any-1', { CI_SHARD_TEST_TIMEOUT_MS: '60000', CI_SHARD_TIMEOUT_MS: '30000', AGENTRUN_TEST_RESULTS: kept });
  assert.equal(status, 1, output);
  assert.match(output, /^test-run: INCOMPLETE .*cut\.test\.mjs has no end/m, output);
  assert.doesNotMatch(output, /INCOMPLETE .*whole\.test\.mjs/, output);
  assert.match(output, /^::error::ci-shard: npm exec -w stall -c "node --test --test-timeout=60000 test\/cut\.test\.mjs test\/whole\.test\.mjs" passed, but not every test file ran to its end/m, output);
  assert.match(output, /^test-run: 1 of 1 files ended; 1 tests, 1 passed/m, 'the suite after it is whole');
  assert.match(output, /planted-line/);
  assert.deepEqual(readdirSync(kept).sort(), ['any-1.stall.ndjson', 'any-1.test-release.ndjson']);
  const text = readFileSync(join(kept, 'any-1.stall.ndjson'), 'utf8');
  assert.match(text, /"type":"pass","name":"is whole"/);
  assert.doesNotMatch(text, /planted/);
});

test('a test file still open after its last test is ended and fails by its name, with what it started; the files beside it and the suite after it run', { timeout: 90_000 }, async (t) => {
  const root = repo('left-open', {
    'test/open.test.mjs': `
      import { spawn } from 'node:child_process';
      import { createServer } from 'node:net';
      import test from 'node:test';
      test('leaves a server and a child that holds its output', () => { createServer().listen(0, '127.0.0.1'); spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { stdio: 'inherit' }); });
    `,
    'test/worker.test.mjs': `
      import { once } from 'node:events';
      import test from 'node:test';
      import { Worker } from 'node:worker_threads';
      test('a worker leaves a child that holds its output', async () => { await once(new Worker("const { spawn } = require('node:child_process'); spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { stdio: ['ignore', 1, 2] }); setInterval(() => {}, 1000); require('node:worker_threads').parentPort.postMessage('up');", { eval: true }), 'message'); });
    `,
    'test/failed.test.mjs': `
      import { createServer } from 'node:net';
      import test from 'node:test';
      test('its clean-up fails before the server closes', (t) => { createServer().listen(0, '127.0.0.1'); t.after(() => { throw new Error('planted: the folder is not empty'); }); });
      test('the test after it', () => new Promise((resolve) => setTimeout(resolve, 1500)));
    `,
    'test/broken.test.mjs': `
      import { createServer } from 'node:net';
      import test, { after } from 'node:test';
      after(() => { throw new Error('planted: the clean-up failed'); });
      test('leaves a server', () => { createServer().listen(0, '127.0.0.1'); });
    `,
    'test/cleans.test.mjs': "import test, { after } from 'node:test'; after(() => new Promise((resolve) => setTimeout(resolve, 2000))); test('cleans up for longer than the bound', () => {});",
    'test/slow.test.mjs': "import test from 'node:test'; test('takes longer than the bound', () => new Promise((resolve) => setTimeout(resolve, 2500)));",
  });
  const { status, output, seconds } = await shard(t, root, 'any-1', { CI_SHARD_TEST_TIMEOUT_MS: '60000', CI_SHARD_TIMEOUT_MS: '60000', CI_SHARD_LEFT_OPEN_MS: '1000', AGENTRUN_TEST_RESULTS: join(scratch, 'left-open-results') });
  assert.equal(status, 1, output);
  for (const name of ['open', 'failed', 'worker']) assert.match(output, new RegExp(`^test-run: LEFT OPEN .*${name}\\.test\\.mjs was still there 1 s after its last test and its clean-up`, 'm'), output);
  assert.match(output, /^test-run: LEFT OPEN .*broken\.test\.mjs was still there 3 s after its last test, its clean-up not over/m, output);
  for (const name of ['open', 'worker']) assert.match(output, new RegExp(`LEFT OPEN .*${name}\\.test\\.mjs .*1 processes it started`), output);
  assert.doesNotMatch(output, /LEFT OPEN .*(?:slow|cleans)\.test\.mjs/, 'a test or a clean-up longer than the bound is left alone');
  for (const name of ['the test after it', 'takes longer than the bound']) assert.match(output, new RegExp(`✔ ${name}`), output);
  assert.match(output, /^test-run: 1 of 1 files ended; 1 tests, 1 passed/m, 'the suite after it ran');
  assert.ok(seconds < 25, `${seconds} s`);
});

test("a suite that runs as a whole gets a folder of its own for its results: pi-browser's script keeps them there, and fails for a file that exits with 0 before its last test", { timeout: 90_000 }, async (t) => {
  const kept = join(scratch, 'whole-results');
  const run = async (name, files, env = {}) => {
    // pi-browser's own script in a package of its own, beside this repository's runner.
    const root = repo(name, files, 'node scripts/run-tests.mjs');
    write(join(root, 'scripts/ci-shards.json'), { rootSuites: ['test:release'], whole: { stall: 'node scripts/run-tests.mjs' }, pools: { any: { shards: 1 } } });
    mkdirSync(join(root, 'packages/stall/scripts'));
    cpSync(join(dirname(script), '../packages/pi-browser/scripts/run-tests.mjs'), join(root, 'packages/stall/scripts/run-tests.mjs'));
    mkdirSync(join(root, 'packages/serve'));
    symlinkSync(join(dirname(script), '../packages/serve/scripts'), join(root, 'packages/serve/scripts'));
    return shard(t, root, 'any-1', { CI_SHARD_TIMEOUT_MS: '30000', AGENTRUN_TEST_RESULTS: join(kept, name), ...env });
  };
  const whole = "import test from 'node:test'; test('is whole', () => { console.log('planted-line'); }); test('has no folder of its own', () => { if (process.env.AGENTRUN_TEST_RESULTS) throw new Error('it has'); });";
  const good = await run('whole-good', { 'test/deep/whole.test.mjs': whole });
  assert.equal(good.status, 0, good.output);
  assert.match(good.output, /^test-run: 1 of 1 files ended; 2 tests, 2 passed/m, good.output);
  assert.deepEqual(readdirSync(join(kept, 'whole-good')).sort(), ['any-1.stall', 'any-1.test-release.ndjson']);
  const text = readFileSync(join(kept, 'whole-good/any-1.stall/results.ndjson'), 'utf8');
  assert.match(text, /"type":"pass","name":"is whole"/);
  assert.doesNotMatch(text, /planted/);
  const open = await run('whole-open', { 'test/open.test.mjs': "import { createServer } from 'node:net'; import test from 'node:test'; test('leaves a server', () => { createServer().listen(0, '127.0.0.1'); });" }, { CI_SHARD_LEFT_OPEN_MS: '1000' });
  assert.equal(open.status, 1, open.output);
  assert.match(open.output, /^test-run: LEFT OPEN .*open\.test\.mjs was still there 1 s after its last test/m, open.output);
  assert.ok(open.seconds < 25, `${open.seconds} s`);
  // The suite's own preload checks what a file left, and node runs no root hook after one that throws.
  const checked = await run('whole-checked', {
    'test/preload.mjs': "import { after } from 'node:test'; after(() => { throw new Error('planted: left behind'); });",
    'test/open.test.mjs': "import { createServer } from 'node:net'; import test from 'node:test'; test('leaves a server', () => { createServer().listen(0, '127.0.0.1'); });",
  }, { CI_SHARD_LEFT_OPEN_MS: '1000' });
  assert.equal(checked.status, 1, checked.output);
  assert.match(checked.output, /^test-run: LEFT OPEN .*open\.test\.mjs was still there 3 s after its last test, its clean-up not over/m, checked.output);
  const cut = await run('whole-cut', {
    'test/cut.test.mjs': "import test from 'node:test'; test('leaves', async () => { await new Promise((r) => setTimeout(r, 50)); process.exit(0); }); test('never ran', () => {});",
    'test/whole.test.mjs': whole,
  });
  assert.equal(cut.status, 1, cut.output);
  assert.match(cut.output, /^test-run: INCOMPLETE .*cut\.test\.mjs has no end/m, cut.output);
  assert.match(cut.output, /^failed: npm run test -w stall$/m, cut.output);
});

test("a failed test's error, a hook's too, is in the log of a shard its own file then holds to the limit, and not in its kept results", { timeout: 90_000 }, async (t) => {
  const root = repo('held', {
    'test/held.test.mjs': "import test from 'node:test'; test('fails', () => { throw new Error('planted-error'); }); test('green body', (t) => { const program = setInterval(() => {}, 1000); t.after(() => { throw new Error('planted-hook'); }); t.after(() => clearInterval(program)); });",
    'test/later.test.mjs': "import test from 'node:test'; test('fails in a later file', () => { throw new Error('planted-later'); });",
  });
  const kept = join(scratch, 'held-results');
  const { status, output } = await shard(t, root, 'any-1', { CI_SHARD_TEST_TIMEOUT_MS: '60000', CI_SHARD_TIMEOUT_MS: '9000', AGENTRUN_TEST_RESULTS: kept });
  assert.equal(status, 1, output);
  assert.match(output, /was killed at the shard's/, output);
  assert.match(output, /^test-run: ERROR fails \(.*held\.test\.mjs:1\)\n {4}Error: planted-error$/m, output);
  assert.match(output, /^test-run: ERROR green body \(.*held\.test\.mjs:1\)\n {4}Error: planted-hook$/m, output);
  assert.match(output, /^test-run: FAILED fails /m, output);
  assert.match(output, /^test-run: FAILED green body /m, output);
  assert.match(output, /^test-run: INCOMPLETE .*held\.test\.mjs has no end: \d+ results$/m, output);
  assert.match(output, /^ {4}Error: planted-later$/m, 'node hands on a later file\'s results only once the run is stopped');
  assert.match(output, /^ℹ tests \d+$/m, 'and the totals with them');
  assert.match(output, /^failed: npm exec -w stall -c /m, output);
  const text = readFileSync(join(kept, 'any-1.stall.ndjson'), 'utf8');
  for (const name of ['fails', 'green body', 'fails in a later file']) assert.ok(text.includes(`"type":"fail","name":"${name}"`), name);
  assert.doesNotMatch(text, /planted/);
});

// A suite ended by a signal before it printed anything (a SIGKILL to its whole process group, as a test that signals pid 0
// sends) left an empty group in the log and a bare `failed:` line. The suite's group is its own (ci-shard starts it
// detached), so the kill below reaches the suite alone, never ci-shard or this file.
test('a suite ended by a signal before it prints anything is named with the signal, and the commands after it still run', { timeout: 90_000 }, async (t) => {
  const root = repo('signalled', {
    'test/signalled.test.mjs': "import test from 'node:test'; test('signals its own process group', () => { process.kill(0, 'SIGKILL'); });",
  });
  const { status, output } = await shard(t, root, 'any-1', { CI_SHARD_TEST_TIMEOUT_MS: '60000', CI_SHARD_TIMEOUT_MS: '30000' });
  assert.equal(status, 1, output);
  assert.match(output, /^::error::ci-shard: npm exec -w stall -c "node --test --test-timeout=60000 test\/signalled\.test\.mjs" was ended by SIGKILL$/m, output);
  assert.match(output, /^failed: npm exec -w stall -c "node --test --test-timeout=60000 test\/signalled\.test\.mjs"$/m, output);
  assert.match(output, /::group::npm exec -c "node --test --test-timeout=60000 release\/ok\.test\.mjs"/, 'the suite after it ran');
});

test('a suite whose tests pass but whose process never exits is killed at the shard\'s limit, with what it started; the commands after it are not run, and each is named', { timeout: 90_000 }, async (t) => {
  const pidFile = join(scratch, 'open.pid');
  const root = repo('open', {
    'test/open.test.mjs': `
      import { writeFileSync } from 'node:fs';
      import test from 'node:test';
      writeFileSync(process.env.CI_SHARD_TEST_PID_FILE, String(process.pid));
      setInterval(() => {}, 1000);
      test('passes, and leaves an interval running', () => {});
    `,
  });
  // The test timeout is long, so on Node 22 (where it bounds the file) the shard's limit is what ends the file.
  const { status, output, seconds } = await shard(t, root, 'any-1', { CI_SHARD_TEST_TIMEOUT_MS: '60000', CI_SHARD_TIMEOUT_MS: '10000', CI_SHARD_TEST_PID_FILE: pidFile });
  assert.equal(status, 1, output);
  assert.match(output, /^::error::ci-shard: npm exec -w stall -c "node --test --test-timeout=60000 test\/open\.test\.mjs" ran [\d.]+ min and was killed at the shard's 0\.2-minute limit$/m, output);
  assert.match(output, /^::error::ci-shard: npm exec -c "node --test --test-timeout=60000 release\/ok\.test\.mjs" was not run: the shard's 0\.2-minute limit had passed$/m, output);
  assert.match(output, /^failed: npm exec -w stall -c "node --test --test-timeout=60000 test\/open\.test\.mjs", npm exec -c "node --test --test-timeout=60000 release\/ok\.test\.mjs"$/m, output);
  const pid = Number(readFileSync(pidFile, 'utf8'));
  assert.ok(await ended(pid), `the test file's process ${pid} is still running 5 s after its suite was killed`);
  assert.ok(seconds < 30, `${seconds} s`);
});

test('a script of a shape ci-shard does not know fails the shard, naming it, before anything runs; every script on main is one it knows', async (t) => {
  const root = repo('unknown', { 'test/ok.test.mjs': "import test from 'node:test'; test('passes', () => {});" }, "node --test 'test/*.test.mjs' && echo done");
  const { status, output } = await shard(t, root, 'any-1', {});
  assert.notEqual(status, 0, output);
  assert.match(output, /stall's test script, "node --test 'test\/\*\.test\.mjs' && echo done", is neither `node --test \[--test-concurrency=<n>\] \[--test-timeout=<ms>\] <files>`/, output);
  assert.doesNotMatch(output, /::group::/, 'nothing ran');
  // This repository's own scripts, every shard: each either gets --test-timeout or is one ci-shard runs as it is.
  const listed = await shard(t, dirname(dirname(script)), '--list', { CI_SHARD_TEST_TIMEOUT_MS: '600000' });
  assert.equal(listed.status, 0, listed.output);
  assert.match(listed.output, /npm exec -w @parcha\/agentrun-serve -c "node --test --test-timeout=600000 --test-concurrency=8 (?:--import=\S+ )?test\/[^"]*"/, listed.output);
  assert.match(listed.output, /npm run test -w @parcha\/pi-browser/, listed.output, 'a whole suite runs as its script is');
  // Unset, a test has 3 minutes: a hung child process costs its shard 3, not 10. A slower test sets its own `timeout`.
  const byDefault = await shard(t, dirname(dirname(script)), '--list', { CI_SHARD_TEST_TIMEOUT_MS: undefined });
  assert.equal(byDefault.status, 0, byDefault.output);
  assert.match(byDefault.output, /npm exec -w @parcha\/agentrun-serve -c "node --test --test-timeout=180000 /, byDefault.output);
  assert.doesNotMatch(byDefault.output, /--test-timeout=600000/, byDefault.output);
});

test('the list of every shard reaches a reader that starts late whole', async (t) => {
  const { NODE_TEST_CONTEXT: _nested, CI_AFFECTED_BASE: _base, CI_ANY_PLAN: _plan, ...env } = process.env;
  const late = execFileSync('sh', ['-c', '"$0" "$1" --list | { sleep 2; cat; }', process.execPath, script], { cwd: dirname(dirname(script)), env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const { output } = await shard(t, dirname(dirname(script)), '--list', {});
  assert.equal(late.length, output.length);
  assert.equal(late, output);
});

test('a cancel that reaches ci-shard stops its suite as the limit does: SIGTERM to its group, SIGKILL 10 s on to what ignores it, and ci-shard exits with the signal\'s status', { timeout: 90_000 }, async (t) => {
  const pidFile = join(scratch, 'stubborn.pid');
  // The suite's test starts a process that ignores SIGTERM, in the suite's group, and never settles. That process writes its pid
  // once its handler is in place.
  const root = repo('stubborn', {
    'test/stubborn.test.mjs': `
      import { execFileSync, spawn } from 'node:child_process';
      import test from 'node:test';
      test('starts a process that ignores SIGTERM, and waits', () => new Promise(() => {
        spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); const fs = require('node:fs'); const file = process.env.CI_SHARD_TEST_PID_FILE; fs.writeFileSync(file + '.tmp', String(process.pid)); fs.renameSync(file + '.tmp', file); setInterval(() => {}, 1000)"], { stdio: 'ignore' });
      }));
    `,
  });
  const run = start(t, root, 'any-1', { CI_SHARD_TEST_PID_FILE: pidFile });
  let pid = null;
  while ((pid = pidIn(pidFile)) === null) await sleep(50);
  killable(pid);
  t.after(() => { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } });
  const sent = Date.now();
  process.kill(run.pid, 'SIGTERM');
  const status = await Promise.race([run.closed, sleep(30_000, 'still running')]);
  const seconds = (Date.now() - sent) / 1000;
  assert.equal(status, 143, run.output());
  assert.ok(await ended(pid), `the suite's process ${pid}, which ignores SIGTERM, is still running 5 s after ci-shard exited`);
  assert.ok(seconds >= 9 && seconds < 25, `${seconds} s: SIGTERM, the 10 s grace, then SIGKILL`);
  assert.doesNotMatch(run.output(), /::group::npm exec -c/, 'the suites after it were not started');
});

// `root`'s files committed as main. The function returned merges a branch that writes `text` to `path` into main, so HEAD is a
// pull request's checkout: the merge commit, whose first parent is the base.
const pullRequests = (root) => {
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  return (path, text) => {
    const branch = `topic-${path.replaceAll('/', '-')}`;
    git('switch', '-q', '-c', branch);
    write(join(root, path), text);
    git('add', '-A');
    git('commit', '-q', '-m', `change ${path}`);
    git('switch', '-q', 'main');
    git('merge', '-q', '--no-ff', '-m', `merge ${path}`, branch);
  };
};

test("a selection that cannot be worked out fails the affected shard before anything runs; the plan job can fall back for all workers", { timeout: 90_000 }, async (t) => {
  const root = join(scratch, 'unselectable');
  // A whole suite whose runner cannot list its files: the selection reads that list, the plan of every test does not.
  write(join(root, 'package.json'), { name: 'unselectable', private: true, workspaces: ['packages/*'], scripts: { 'test:release': "node --test 'release/*.test.mjs'" } });
  write(join(root, 'scripts/ci-shards.json'), { rootSuites: ['test:release'], whole: { w: 'node run.mjs' }, pools: { any: { shards: 1, affected: true } } });
  write(join(root, 'release/ok.test.mjs'), "import test from 'node:test'; test('release', () => {});");
  write(join(root, 'packages/w/package.json'), { name: 'w', scripts: { test: 'node run.mjs' } });
  write(join(root, 'packages/w/run.mjs'), "if (process.argv.includes('--list')) { console.error('w cannot list its files'); process.exit(1); }\n");
  write(join(root, 'packages/w/src/w.mjs'), 'export const w = 1;\n');
  pullRequests(root)('packages/w/src/w.mjs', 'export const w = 2;\n');
  const failed = await shard(t, root, 'any-1', { CI_AFFECTED_BASE: 'HEAD^1' });
  assert.equal(failed.status, 1, failed.output);
  assert.match(failed.output, /^ci-shard: the tests the changes since HEAD\^1 reach cannot be worked out: w: `node run\.mjs --list` exited 1/m, failed.output);
  assert.doesNotMatch(failed.output, /::group::|every test runs/, 'it neither ran a test nor fell back to every test');
  const fallback = await shard(t, root, '--matrix', { CI_AFFECTED_BASE: 'HEAD^1' });
  assert.equal(fallback.status, 0, fallback.output);
  assert.match(fallback.output, /^any_plan=full$/m);
  const every = await shard(t, root, 'any-1', { CI_AFFECTED_BASE: 'HEAD^1', CI_ANY_PLAN: 'full' });
  assert.equal(every.status, 0, every.output);
  for (const command of ['npm run test -w w', 'release/ok.test.mjs']) assert.match(every.output, new RegExp(`^::group::.*${command.replaceAll('.', '\\.')}`, 'm'), every.output);
});

test("the matrix and workers agree on a pull request's near tests, whatever root it changes, and run everything in the queue", { timeout: 90_000 }, async (t) => {
  const root = join(scratch, 'affected');
  write(join(root, 'package.json'), { name: 'affected', private: true, workspaces: ['packages/*'], scripts: { 'test:release': "node --test 'release/*.test.mjs'" } });
  write(join(root, 'scripts/ci-shards.json'), { rootSuites: ['test:release'], pools: { any: { shards: 2, affected: true } } });
  write(join(root, 'release/ok.test.mjs'), "import test from 'node:test'; test('release', () => {});");
  write(join(root, 'packages/p/package.json'), { name: 'p', scripts: { test: "node --test 'test/*.test.mjs'" } });
  write(join(root, 'packages/p/src/one.mjs'), 'export const one = 1;\n');
  write(join(root, 'packages/p/test/one.test.mjs'), "import test from 'node:test'; import { one } from '../src/one.mjs'; test('one', () => {});");
  write(join(root, 'packages/p/test/two.test.mjs'), "import test from 'node:test'; test('two', () => {});");
  const merge = pullRequests(root);
  merge('packages/p/src/one.mjs', 'export const one = 2;\n');
  const env = { CI_AFFECTED_BASE: 'HEAD^1' };
  const matrix = async (env) => {
    const output = join(scratch, 'matrix-output');
    write(output, '');
    const run = await shard(t, root, '--matrix', { ...env, GITHUB_OUTPUT: output });
    assert.equal(run.status, 0, run.output);
    return Object.fromEntries(readFileSync(output, 'utf8').trim().split('\n').map((line) => line.split('=')));
  };
  const narrow = await matrix(env);
  assert.deepEqual(JSON.parse(narrow.test_shards), ['checks', 'any-1'], 'the package consumers are the merge queue\'s, unless a package manifest changes');
  const first = await shard(t, root, 'any-1', { ...env, CI_ANY_PLAN: narrow.any_plan });
  assert.equal(first.status, 0, first.output);
  assert.match(first.output, /^ {2}packages\/p\/src\/one\.mjs: 1 by import$/m, first.output);
  assert.match(first.output, /^ci-shard: the any pool runs the 1 test file or suite nearest these changes, not every one; the merge queue runs every test$/m, first.output);
  assert.match(first.output, /^::group::npm exec -w p -c "node --test --test-timeout=\d+ test\/one\.test\.mjs"$/m, first.output);
  assert.equal([...first.output.matchAll(/^::group::npm /gm)].length, 1, first.output);
  const drift = await shard(t, root, 'any-1', { CI_AFFECTED_BASE: 'missing', CI_ANY_PLAN: narrow.any_plan });
  assert.equal(drift.status, 1, drift.output);
  assert.match(drift.output, /disagrees with the plan/);
  assert.doesNotMatch(drift.output, /::group::npm /);
  const queue = await matrix({});
  assert.deepEqual(JSON.parse(queue.test_shards), ['checks', 'packages', 'source', 'any-1', 'any-2']);
  assert.deepEqual(await matrix({ CI_AFFECTED_BASE: 'missing' }), queue);
  // A workflow or script picks what names it, like any path: the merge queue runs the rest.
  merge('.github/workflows/ci.yml', 'on: push\n');
  const shared = await matrix(env);
  assert.deepEqual(JSON.parse(shared.test_shards), ['checks', 'any-1']);
  const none = await shard(t, root, 'any-1', env);
  assert.equal(none.status, 0, none.output);
  assert.doesNotMatch(none.output, /::group::npm /);
  // The merge queue: every test, shared between the two shards.
  const full = [await shard(t, root, 'any-1', {}), await shard(t, root, 'any-2', {})];
  for (const run of full) assert.equal(run.status, 0, run.output);
  const ran = full.flatMap((run) => [...run.output.matchAll(/^::group::(.*)$/gm)].flatMap((m) => m[1].match(/[\w/]+\.test\.mjs/g)));
  assert.deepEqual(ran.sort(), ['release/ok.test.mjs', 'test/one.test.mjs', 'test/two.test.mjs']);
});

test("a pull request's shard gets the PDF and video tools when a test its change picks, or a helper of one, names them; in the queue every shard does", { timeout: 60_000 }, async (t) => {
  const root = join(scratch, 'tools');
  write(join(root, 'package.json'), { name: 'tools', private: true, workspaces: ['packages/*'], scripts: { 'test:release': "node --test 'release/*.test.mjs'" } });
  write(join(root, 'scripts/ci-shards.json'), { rootSuites: ['test:release'], pools: { any: { shards: 2, affected: true } } });
  write(join(root, 'release/ok.test.mjs'), "import test from 'node:test'; test('release', () => {});");
  write(join(root, 'packages/p/package.json'), { name: 'p', scripts: { test: "node --test 'test/*.test.mjs'" } });
  // Each source file has one test beside it: one that draws a page itself, one through two helpers, one that needs none.
  for (const [name, line] of [['draws', "const page = 'pdf_pages';"], ['helped', "import './helper.mjs';"], ['plain', '']]) {
    write(join(root, `packages/p/src/${name}.mjs`), 'export const one = 1;\n');
    write(join(root, `packages/p/test/${name}.test.mjs`), `import test from 'node:test'; import { one } from '../src/${name}.mjs'; ${line} test('${name}', () => {});`);
  }
  write(join(root, 'packages/p/test/helper.mjs'), "import './deeper.mjs';\n");
  write(join(root, 'packages/p/test/deeper.mjs'), "import './helper.mjs';\nexport const probe = ['ffprobe', '-version'];\n");
  // A test every change runs, for it lists src/, only mentions a tool: it is no reason to install them.
  write(join(root, 'packages/p/test/scan.test.mjs'), "import test from 'node:test'; import { readdirSync } from 'node:fs'; test('scan: no ffmpeg', () => { readdirSync('src'); });");
  const merge = pullRequests(root);
  const toolShards = async (env) => {
    const run = await shard(t, root, '--matrix', env);
    assert.equal(run.status, 0, run.output);
    return JSON.parse(run.output.match(/^tool_shards=(.*)$/m)[1]);
  };
  for (const [name, wanted] of [['draws', ['any-1']], ['helped', ['any-1']], ['plain', []]]) {
    merge(`packages/p/src/${name}.mjs`, 'export const one = 2;\n');
    assert.deepEqual(await toolShards({ CI_AFFECTED_BASE: 'HEAD^1' }), wanted, name);
  }
  // The queue's plan job installs nothing (ci.yml): its plan reads no package, TypeScript among them.
  const bare = join(root, 'bare.mjs');
  write(bare, "import { registerHooks } from 'node:module'; registerHooks({ resolve(name, context, next) { if (!/^(node:|file:|[./])/.test(name)) throw new Error(`${name} is not installed`); return next(name, context); } });");
  assert.deepEqual(await toolShards({ NODE_OPTIONS: `--import=${pathToFileURL(bare).href}` }), ['any-1', 'any-2'], 'the queue');
  assert.deepEqual(await toolShards({ CI_AFFECTED_BASE: 'missing' }), ['any-1', 'any-2'], 'a change that cannot be read');
});
