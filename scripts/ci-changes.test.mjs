// Which of ci.yml's side jobs a pull request reaches (scripts/ci-changes.mjs): a change no job's paths name skips it, a
// package reaches the jobs that take it or a package depending on it, and an unknown path, a shared root, an unreadable
// diff or any event but a pull request runs every job. Then ci.yml: each gated job waits for the changes job and starts on
// its own output alone, and verify counts the Postgres suite or the console as skipped only where the changes job said so.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, globSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import ts from 'typescript';
import { parse } from 'yaml';
import { readPackages, resolver } from './test-affected.mjs';
import { ALL_ON, JOBS, jobsFor, outputName, packageDirs, readWorkspace } from './ci-changes.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const script = join(repo, 'scripts/ci-changes.mjs');
const every = Object.keys(JOBS);
const on = (changed, event = 'pull_request') => {
  const { jobs } = jobsFor({ event, changed });
  return every.filter((job) => jobs[job]);
};

test('a change no side job reads runs none of them', () => {
  assert.deepEqual(on(['changes/a-fix.md', 'CONTRIBUTING.md', 'spec/lean/AgentRun/Model.lean', 'docs/images/flow.png', 'examples/data.json']), []);
  assert.deepEqual(on(['packages/eve/src/index.ts']), ['deploy-compose'], 'a package nothing else takes reaches only the image, built from every package');
});

test('a package reaches the jobs that take it, or a package that depends on it', () => {
  assert.deepEqual(on(['spec/receipts/Receipts.tla']), ['receipts-spec']);
  assert.deepEqual(on(['apps/console/src/App.tsx']), ['console', 'deploy-compose', 'console-e2e']);
  assert.deepEqual(on(['packages/computer/daemon/main.go']), ['serve-postgres', 'computer-docker', 'deploy-compose', 'phoned', 'console-e2e', 'python-client', 'stranger', 'macos-local-run']);
  assert.deepEqual(on(['packages/import/src/cli.ts']), ['serve-postgres', 'deploy-compose', 'console-e2e', 'python-client', 'stranger', 'macos-local-run', 'binary']);
  assert.deepEqual(on(['packages/run-adapters-codex/src/binary.ts']), ['serve-postgres', 'deploy-compose', 'runas', 'console-e2e', 'python-client', 'stranger', 'macos-local-run']);
  assert.deepEqual(on(['packages/serve/src/server.ts']), every.filter((job) => !['console', 'computer-docker', 'real-chrome', 'phoned', 'binary', 'receipts-spec'].includes(job)));
  assert.deepEqual(on(['python/agentrun/client.py', 'connector/src/x.py']), ['python-client']);
  assert.deepEqual(on(['packages/dsl/README.md']), ['serve-postgres', 'console', 'deploy-compose', 'console-e2e', 'python-client', 'stranger', 'macos-local-run'], 'the full console still takes the whole DSL package');
  assert.deepEqual(on(['.bun-version']), ['binary']);
});

test('only the console narrows when the changes job checks the wording', () => {
  assert.deepEqual(on(['docs/guide.md']), []);
  for (const path of [
    'README.md', 'python/README.md', 'packages/computer-bench/suites/demo/guide.md',
    'docs/guide.md', 'examples/typed-research.ts', 'examples/starter/run.mjs', 'deploy/fly/README.md',
    'packages/agentrun/lib/cli.mjs', 'packages/client/src/client.ts', 'packages/serve/skills/setup/SKILL.md',
    'packages/serve/src/server.ts', 'packages/serve/test/server.test.mjs', 'packages/web/src/server.ts',
  ]) assert.ok(!on([path]).includes('console'), path);
  assert.ok(on(['packages/serve/test/server.test.mjs']).includes('console-e2e'));
  assert.ok(on(['packages/serve/test/server.test.mjs']).includes('serve-postgres'));
});

test('the console runs for its build, aliases, types, fixtures and raw inputs, on either side of a rename', () => {
  for (const path of [
    'apps/console/.storybook/main.ts', 'apps/console/pnpm-lock.yaml', 'apps/console/e2e/run.mjs',
    'packages/dsl/src/workflow.ts', 'packages/dsl/test/fixtures/edit/keyed.workflow.json',
    'packages/workflow-ui/src/lib/workflowSchema.ts', 'packages/serve/src/timeline/util.ts',
    'packages/serve/src/tool-names.ts', 'packages/serve/src/page.ts', 'packages/serve/src/model.ts',
    'packages/serve/templates/starter/workflow.json', 'packages/serve/src/redact/shapes.json',
    'packages/serve/test/fixtures/run-export/golden.json', 'packages/client/src/run-status.ts',
    'packages/client/src/restart-policy.ts', 'packages/web/src/text-urls.ts', 'packages/pi-browser/src/core/contract.ts',
    'packages/new-package/src/index.ts', 'packages/client/src/run-status.mjs',
    'packages/serve/unknown/format.dat', 'packages/serve/tsconfig.json', 'packages/web/package.json', 'packages/client/pnpm-lock.yaml',
  ]) {
    for (const pair of [[path, 'docs/guide.md'], ['docs/guide.md', path]]) assert.ok(on(pair).includes('console'), path);
  }
});

// Follow the console's actual imports, including type-only ones. A raw import reads only that file's bytes.
// A normal import of the same file still follows its imports. Globs and files read by path are covered above.
test('the console gate covers the transitive imports of its sources, tests, configs and stories', () => {
  const resolve = resolver(repo, readPackages(repo));
  const workspace = readWorkspace(repo);
  const files = new Set(globSync(['apps/console/*.{ts,js,mjs}', 'apps/console/.storybook/*.{ts,tsx}', 'apps/console/src/**/*.{ts,tsx,mjs}'], { cwd: repo }).map((path) => path.replaceAll('\\', '/')));
  assert.ok(files.has('apps/console/src/main.tsx') && files.has('apps/console/.storybook/main.ts'));
  const outside = new Set();
  for (const file of files) {
    const text = readFileSync(join(repo, file), 'utf8');
    for (const { fileName } of ts.preProcessFile(text, true, true).importedFiles) {
      const target = resolve(file, fileName);
      if (!target || target.startsWith('apps/console/')) continue;
      assert.ok(jobsFor({ event: 'pull_request', changed: [target], workspace }).jobs.console, file + ' imports ' + target);
      outside.add(target);
      if (!fileName.includes('?raw') && /\.[cm]?[jt]sx?$/.test(target)) files.add(target);
    }
  }
  for (const input of ['packages/serve/src/model.ts', 'packages/web/src/text-urls.ts', 'packages/client/src/restart-policy.ts']) assert.ok(outside.has(input), input);
});

test('an unknown path, a shared root, an unreadable or empty diff and any event but a pull request run every job', () => {
  for (const path of ['some-new-folder/file.txt', 'some-new-folder/tsconfig.json', 'spec/computer/protocol.json', '.github/workflows/ci.yml', '.github/actions/changed-paths/action.yml', 'scripts/ci-changes.mjs', 'scripts/stranger.mjs', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.base.json', '.nvmrc']) {
    assert.deepEqual(on(['changes/a-fix.md', path]), every, path);
  }
  assert.match(jobsFor({ event: 'pull_request', changed: ['weird/file'] }).all, /weird\/file is a path no job names/);
  assert.deepEqual(on(Object.assign([], { error: 'bad revision' })), every);
  assert.deepEqual(on([]), every);
  for (const event of ['merge_group', 'push', 'workflow_dispatch', '']) assert.deepEqual(on(['changes/a-fix.md'], event), every, event || 'no event');
});

test("a package's jobs take every workspace package it depends on, of every kind, read from the manifests", () => {
  const workspace = new Map([
    ['a', { dir: 'packages/a/', deps: ['b'] }],
    ['b', { dir: 'packages/b/', deps: ['c', 'a'] }],
    ['c', { dir: 'packages/c/', deps: [] }],
    ['d', { dir: 'packages/d/', deps: ['a'] }],
  ]);
  assert.deepEqual(packageDirs(workspace, ['a']), ['packages/a/', 'packages/b/', 'packages/c/'], 'a cycle ends');
  assert.deepEqual(packageDirs(workspace, ['c']), ['packages/c/']);
  assert.throws(() => packageDirs(workspace, ['e']), /e is no workspace package/);
  const serve = packageDirs(readWorkspace(repo), ['@parcha/agentrun-serve']);
  for (const dir of ['packages/serve/', 'packages/dsl/', 'packages/pi-browser/', 'packages/computer/', 'packages/run-adapters/']) assert.ok(serve.includes(dir), dir);
  assert.ok(!serve.includes('packages/eve/'), 'the server does not take eve');
  // Every package a job names is one of the workspace's, and every folder or file a job names is in the checkout.
  for (const [job, { paths = [], packages = [] }] of Object.entries(JOBS)) {
    assert.doesNotThrow(() => packageDirs(readWorkspace(repo), packages), job);
    for (const path of paths) if (typeof path === 'string') assert.ok(existsSync(join(repo, path)), `${job}: ${path} is in the checkout`);
  }
  assert.ok(ALL_ON.includes('scripts/') && ALL_ON.includes('.github/'), 'this script and ci.yml are shared roots');
});

test("the command writes every job's output, and runs every job when the diff cannot be read", (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-changes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const output = join(dir, 'output');
  const run = (args, cwd = repo) => spawnSync(process.execPath, [script, ...args], { cwd, env: { ...process.env, GITHUB_OUTPUT: output }, encoding: 'utf8' });
  const outputs = () => Object.fromEntries(readFileSync(output, 'utf8').trim().split('\n').map((line) => line.split('=')));
  const docs = run(['--event', 'pull_request', 'changes/a-fix.md']);
  assert.equal(docs.status, 0, docs.stderr);
  assert.deepEqual(outputs(), Object.fromEntries(every.map((job) => [outputName(job), 'false'])));
  assert.match(docs.stdout, /address variable and Settings wording passed/);
  assert.match(docs.stdout, /^receipts-spec: skipped, no changed path reaches it$/m);
  rmSync(output);
  const spec = run(['--event', 'pull_request', 'spec/receipts/Receipts.tla']);
  assert.match(spec.stdout, /^receipts-spec: runs, spec\/receipts\/Receipts\.tla reaches it$/m);
  assert.equal(outputs().receipts_spec, 'true');
  execFileSync('git', ['init', '-q', dir]);
  rmSync(output);
  const unreadable = run(['--event', 'pull_request', '--base', 'HEAD^1'], dir);
  assert.equal(unreadable.status, 0, unreadable.stderr);
  assert.doesNotMatch(unreadable.stdout, /address variable and Settings wording passed/);
  assert.match(unreadable.stdout, /^every job runs: the changed paths cannot be read/);
  assert.deepEqual(outputs(), Object.fromEntries(every.map((job) => [outputName(job), 'true'])));
  assert.equal(run(['--event', 'pull_request']).status, 2, 'no base and no paths is a usage error');
});

for (const [name, wording, expected] of [
  ['obsolete address', 'AGENTRUN_URL', /packages\/serve\/src\/suggestions\.ts:\d+/],
  ['unknown Settings label', 'Settings \u2192 Missing tab', /Settings \u2192 Missing tab/],
]) {
  test(`the command rejects an ${name} without publishing job outputs`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'ci-wording-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
    const output = join(dir, 'output');
    const path = 'packages/serve/src/suggestions.ts';
    // Only the child sees the bad line. Other tests read the same checkout concurrently.
    const inject = `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const read = fs.readFileSync;
      fs.readFileSync = (file, ...args) => file === ${JSON.stringify(join(repo, path))}
        ? read(file, ...args) + ${JSON.stringify('\n// ' + wording)}
        : read(file, ...args);
      syncBuiltinESMExports();
    `;
    const result = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(inject)}`, script, '--event', 'pull_request', path], {
      cwd: repo, env: { ...process.env, GITHUB_OUTPUT: output }, encoding: 'utf8',
    });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, expected);
    assert.ok(!existsSync(output), 'no output may precede a failed wording check');
  });
}

const bash = (script, env) => spawnSync('bash', ['-e', '-c', script], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' }).status;

test('ci.yml: each gated job waits for the changes job and starts on its own output; verify counts a skip only where the changes job said so', () => {
  const { jobs } = parse(readFileSync(join(repo, '.github/workflows/ci.yml'), 'utf8'));
  const changes = jobs.changes;
  assert.deepEqual(changes.outputs, Object.fromEntries(every.map((job) => [outputName(job), `\${{ steps.jobs.outputs.${outputName(job)} }}`])), 'the changes job passes on every job\'s output');
  const step = changes.steps.find((candidate) => candidate.id === 'jobs');
  assert.equal(step.run, 'node scripts/ci-changes.mjs --event "$EVENT" --base HEAD^1');
  assert.equal(step.env.EVENT, '${{ github.event_name }}', 'the merge queue\'s event runs every job');
  assert.equal(changes.steps.find((candidate) => /^actions\/checkout@/.test(candidate.uses ?? '')).with['fetch-depth'], 2, 'HEAD^1 is in the checkout');
  for (const job of every) {
    assert.ok([jobs[job].needs].flat().includes('changes'), `${job} waits for the changes job`);
    const gate = `needs.changes.outputs.${outputName(job)} == 'true'`;
    assert.ok(jobs[job].if === gate || jobs[job].if.endsWith(` && ${gate}`), `${job} starts on its own output: ${jobs[job].if}`);
    assert.ok(!/always\(\)|!cancelled\(\)|failure\(\)/.test(jobs[job].if), `${job} does not run when the changes job failed`);
    assert.ok(!JSON.stringify(jobs[job].steps).includes('steps.paths'), `${job} checks no paths of its own`);
  }
  // The server's image is built once for the two jobs that run it, when either of them runs, and each waits for it.
  const imageJobs = ['deploy-compose', 'image-custody'];
  assert.equal(jobs['server-image'].if, imageJobs.map((job) => `needs.changes.outputs.${outputName(job)} == 'true'`).join(' || '));
  assert.deepEqual(jobs['server-image'].needs, ['changes']);
  for (const job of imageJobs) assert.ok(jobs[job].needs.includes('server-image'), `${job} loads the server-image job's image`);
  // A job is gated here or runs on every pull request; a new job chooses.
  const ungated = ['build', 'plan', 'changes', 'test', 'test-lean', 'import-wasm', 'verify', 'lean'];
  assert.deepEqual(Object.keys(jobs).filter((job) => !every.includes(job) && job !== 'server-image').sort(), ungated.sort());
  for (const job of ungated) assert.ok(!/needs\.changes/.test(jobs[job].if ?? ''), `${job} runs on every change`);
  // The stranger job installs the packages its matrix names: those are the packages it is gated on.
  const strangers = jobs.stranger.strategy.matrix.spec.map((spec) => JSON.parse(readFileSync(join(repo, 'scripts/stranger', `${spec}.json`), 'utf8')).package);
  assert.deepEqual(JOBS.stranger.packages, strangers);

  const verify = jobs.verify;
  assert.ok(verify.needs.includes('changes'));
  const [gate] = verify.steps.filter((candidate) => candidate.if === "needs.plan.outputs.release_only != 'true'");
  assert.equal(gate.env.CHANGES, '${{ needs.changes.result }}');
  assert.equal(gate.env.POSTGRES_REACHED, '${{ needs.changes.outputs.serve_postgres }}');
  assert.equal(gate.env.CONSOLE_REACHED, '${{ needs.changes.outputs.console }}');
  const green = { PLAN: 'success', CHANGES: 'success', EXCLUDE: '[]', RESULT: 'success', LEAN_SHARDS: 'success', POSTGRES: 'success', POSTGRES_REACHED: 'true', CONSOLE: 'success', CONSOLE_REACHED: 'true', IMPORT_WASM: 'success' };
  assert.equal(bash(gate.run, green), 0);
  for (const [result, reached] of [['POSTGRES', 'POSTGRES_REACHED'], ['CONSOLE', 'CONSOLE_REACHED']]) {
    assert.equal(bash(gate.run, { ...green, [result]: 'skipped', [reached]: 'false' }), 0, `${result} skipped on a change that does not reach it`);
    for (const said of ['true', '']) assert.notEqual(bash(gate.run, { ...green, [result]: 'skipped', [reached]: said }), 0, `${result} skipped where the changes job said ${said || 'nothing'}`);
    for (const bad of ['failure', 'cancelled', '']) assert.notEqual(bash(gate.run, { ...green, [result]: bad, [reached]: 'false' }), 0, `${result} ${bad || 'empty'}`);
  }
  for (const bad of ['failure', 'cancelled', 'skipped', '']) assert.notEqual(bash(gate.run, { ...green, CHANGES: bad, POSTGRES: 'skipped', POSTGRES_REACHED: 'false' }), 0, `the changes job ${bad || 'empty'} fails verify`);
});
