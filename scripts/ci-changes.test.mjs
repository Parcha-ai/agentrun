// Which of ci.yml's side jobs a pull request starts (scripts/ci-changes.mjs): a job only for a change to what it alone tests,
// and every job for an unreadable diff or any event but a pull request. Then ci.yml: each gated job waits for the changes job
// and starts on its own output alone, and verify, run here on made-up results, lets no job but those a pull request left out
// be missing.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { parse } from 'yaml';
import { JOBS, jobsFor, outputName } from './ci-changes.mjs';
import { skipIfMissing } from './test-program.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const script = join(repo, 'scripts/ci-changes.mjs');
const every = Object.keys(JOBS);
const on = (changed, event = 'pull_request') => {
  const { jobs } = jobsFor({ event, changed });
  return every.filter((job) => jobs[job]);
};

test('a source change starts no side job on a pull request: the merge queue runs them', () => {
  for (const path of ['packages/serve/src/server.ts', 'packages/serve/test/server.test.mjs', 'packages/client/src/client.ts', 'packages/run-adapters-codex/src/binary.ts', 'packages/eve/src/index.ts',
    'changes/a-fix.md', 'CONTRIBUTING.md', 'docs/images/flow.png', 'some-new-folder/file.txt', '.github/workflows/ci.yml', 'scripts/ci-changes.mjs', 'package.json']) assert.deepEqual(on([path]), [], path);
});

test('a change to what a job alone tests starts that job', () => {
  for (const [path, jobs] of Object.entries({
    'spec/receipts/Receipts.tla': ['receipts-spec'],
    'apps/console/src/App.tsx': ['console'],
    'apps/console/e2e/run.mjs': ['console', 'console-e2e'],
    'packages/workflow-ui/src/lib/workflowSchema.ts': ['console'],
    'packages/computer/daemon/main.go': ['computer-docker'],
    'packages/computer/test/sync-folder-cases.mjs': ['computer-docker'],
    'packages/computer/test/phoned/driver.test.mjs': ['phoned'],
    'packages/serve/runas/main.go': ['runas', 'pane-jail'],
    'packages/serve/scripts/test-run.mjs': ['runas', 'pane-jail', 'computer-docker', 'real-chrome', 'phoned', 'macos-local-run', 'binary'],
    'packages/run-adapters-claude-agent/src/host/egress.ts': ['runas'],
    'packages/serve/docker/Dockerfile': ['deploy-compose', 'image-custody'],
    'deploy/compose.yaml': ['deploy-compose'],
    'packages/serve/src/workspace/beneath.ts': ['macos-local-run'],
    'packages/serve/src/runner/agent-repo.ts': ['macos-local-run'],
    'packages/pi-browser/src/core/contract.ts': ['real-chrome'],
    'packages/import/src/cli.ts': ['binary'],
    'python/agentrun/client.py': ['python-client'],
    'packages/dsl/src/workflow.ts': ['lean'],
    'spec/lean/AgentRun/Model.lean': ['lean'],
    '.github/actions/lean-toolchain/action.yml': ['lean'],
    'packages/serve/test/durable-crash-sweep.test.mjs': ['lean'],
    'packages/serve/package.json': ['stranger', 'packages'],
    'pnpm-lock.yaml': ['packages'],
    'scripts/verify-source.mjs': ['source'],
    'scripts/build-binary.mjs': ['binary'],
    'scripts/ci-at-once.sh': ['deploy-compose', 'image-custody'],
  })) assert.deepEqual(on(['changes/a-fix.md', path]).sort(), jobs.sort(), path);
});

test('an unreadable or empty diff and any event but a pull request run every job', () => {
  assert.deepEqual(on(Object.assign([], { error: 'bad revision' })), every);
  assert.deepEqual(on([]), every);
  for (const event of ['merge_group', 'push', 'workflow_dispatch', '']) assert.deepEqual(on(['changes/a-fix.md'], event), every, event || 'no event');
});

test("a job starts for a change to any script or test file its own steps run, but the two every job shares", () => {
  const { jobs } = parse(readFileSync(join(repo, '.github/workflows/ci.yml'), 'utf8'));
  const shared = ['scripts/ci-build-output.mjs', 'packages/serve/test/fixtures/sqlite-guard-register.mjs'];
  const seen = [];
  for (const job of every.filter((name) => jobs[name])) {
    const steps = JSON.stringify(jobs[job]);
    const folders = ['', ...[...steps.matchAll(/"working-directory":"([^"$]+)"/g)].map((match) => `${match[1]}/`)];
    for (const [named] of steps.matchAll(/(?:scripts|packages|apps|deploy|python|spec|examples|test)\/[\w./-]+\.(?:mjs|sh|py)/g)) {
      const path = folders.map((folder) => folder + named).find((path) => existsSync(join(repo, path)) && !path.includes('/dist/'));
      if (path === undefined || shared.includes(path)) continue;
      seen.push(path);
      assert.ok(on([path]).includes(job), `${job} runs ${path}`);
    }
  }
  assert.ok(seen.length >= 20, `${seen.length} files found in the jobs' steps`);
});

test("each path a job names is in the checkout, and the lean job's workflow tests are the lean pool's", () => {
  const tracked = execFileSync('git', ['-C', repo, 'ls-files'], { encoding: 'utf8', maxBuffer: 1 << 26 }).split('\n');
  for (const [job, patterns] of Object.entries(JOBS)) for (const pattern of patterns) {
    if (typeof pattern === 'string') assert.ok(existsSync(join(repo, pattern)), `${job}: ${pattern} is in the checkout`);
    else assert.ok(tracked.some((path) => pattern.test(path)), `${job}: ${pattern} matches a file here`);
  }
  const { scripts } = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
  for (const glob of scripts['test:workflows'].split(' ').filter((word) => word.startsWith('packages/'))) assert.ok(on([glob.replace('*', 'x')]).includes('lean'), glob);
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
  assert.match(docs.stdout, /^receipts-spec: left to the merge queue$/m);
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

test('ci.yml: each gated job waits for the changes job and starts on its own output', () => {
  const { jobs } = parse(readFileSync(join(repo, '.github/workflows/ci.yml'), 'utf8'));
  const changes = jobs.changes;
  assert.deepEqual(changes.outputs, Object.fromEntries(every.map((job) => [outputName(job), `\${{ steps.jobs.outputs.${outputName(job)} }}`])), 'the changes job passes on every job\'s output');
  const step = changes.steps.find((candidate) => candidate.id === 'jobs');
  assert.equal(step.run, 'node scripts/ci-changes.mjs --event "$EVENT" --base HEAD^1');
  assert.equal(step.env.EVENT, '${{ github.event_name }}', 'the merge queue\'s event runs every job');
  assert.equal(changes.steps.find((candidate) => /^actions\/checkout@/.test(candidate.uses ?? '')).with['fetch-depth'], 2, 'HEAD^1 is in the checkout');
  // packages and source are shards of the test job, which the plan job names (ci-shard.mjs --matrix).
  const gated = every.filter((job) => !['packages', 'source'].includes(job));
  for (const job of [...gated, 'test-lean']) {
    const gate = `needs.changes.outputs.${outputName(job === 'test-lean' ? 'lean' : job)} == 'true'`;
    assert.ok([jobs[job].needs].flat().includes('changes'), `${job} waits for the changes job`);
    // The lean job also runs when a lean shard failed, and says which captures are missing.
    assert.ok([gate, `needs.plan.outputs.release_only != 'true' && ${gate}`, ...(job === 'lean' ? [`\${{ !cancelled() && ${gate} }}`] : [])].includes(jobs[job].if), `${job} starts on its own output: ${jobs[job].if}`);
  }
  // The server's image is built once for the two jobs that run it, when either of them runs, and each waits for it.
  const imageJobs = ['deploy-compose', 'image-custody'];
  assert.equal(jobs['server-image'].if, imageJobs.map((job) => `needs.changes.outputs.${outputName(job)} == 'true'`).join(' || '));
  for (const job of imageJobs) assert.ok(jobs[job].needs.includes('server-image'), `${job} loads the server-image job's image`);
  // A job is gated here, by the plan, or runs on every pull request; a new job chooses.
  const others = ['build', 'plan', 'changes', 'test', 'test-lean', 'serve-postgres', 'server-image', 'import-wasm', 'verify'];
  assert.deepEqual(Object.keys(jobs).filter((job) => !gated.includes(job)).sort(), others.sort());
  assert.equal(jobs['serve-postgres'].if, "needs.plan.outputs.release_only != 'true' && needs.plan.outputs.pg_shards != '[]'");
});

test('verify needs every job but lean: in the merge queue each must pass, and a pull request may only leave out a job of its own choosing', (t) => {
  if (skipIfMissing('jq', t)) return;
  const { jobs } = parse(readFileSync(join(repo, '.github/workflows/ci.yml'), 'utf8'));
  const { verify } = jobs;
  assert.deepEqual([...verify.needs].sort(), Object.keys(jobs).filter((job) => !['verify', 'lean'].includes(job)).sort());
  assert.equal(verify.if, 'always()');
  const [gate] = verify.steps;
  assert.equal(gate.if, undefined, 'it judges every run');
  assert.deepEqual(gate.env, { EVENT: '${{ github.event_name }}', RELEASE_ONLY: '${{ needs.plan.outputs.release_only }}', EXCLUDE: '${{ needs.plan.outputs.test_exclude }}', NEEDS: '${{ toJSON(needs) }}' });
  const judge = (event, results = {}, { release = 'false', exclude = '[]' } = {}) => {
    const needs = Object.fromEntries(verify.needs.map((job) => [job, { result: results[job] ?? 'success', outputs: {} }]));
    const { status, stdout } = spawnSync('bash', ['-e', '-c', gate.run], { env: { PATH: process.env.PATH, EVENT: event, RELEASE_ONLY: release, EXCLUDE: exclude, NEEDS: JSON.stringify(needs) }, encoding: 'utf8' });
    return [status, stdout.trim()];
  };
  const pass = [0, 'every job this change needs passed'];
  for (const event of ['pull_request', 'merge_group']) {
    assert.deepEqual(judge(event), pass);
    for (const job of verify.needs) for (const result of ['failure', 'cancelled']) assert.deepEqual(judge(event, { [job]: result }), [1, `::error::${job}: ${result}`], `${event} ${job} ${result}`);
    for (const job of ['build', 'plan', 'changes', 'test']) assert.deepEqual(judge(event, { [job]: 'skipped' }), [1, `::error::${job}: skipped`], `${event} ${job}`);
    assert.deepEqual(judge(event, {}, { exclude: '[{"shard":"any-1"}]' }), [1, '::error::the plan cut test shards from a change that is not release-only']);
  }
  const optional = verify.needs.filter((job) => !['build', 'plan', 'changes', 'test'].includes(job));
  assert.deepEqual(judge('pull_request', Object.fromEntries(optional.map((job) => [job, 'skipped']))), pass, 'a pull request that starts no side job passes on the rest');
  for (const job of optional) assert.deepEqual(judge('merge_group', { [job]: 'skipped' }), [1, `::error::${job}: skipped`], `the merge queue runs ${job}`);
  // A red build skips every job behind it: the skips say nothing, the build does.
  assert.deepEqual(judge('pull_request', { build: 'failure', test: 'skipped', 'serve-postgres': 'skipped' }), [1, '::error::build: failure\n::error::test: skipped']);
  const cut = { 'serve-postgres': 'skipped', console: 'skipped', 'import-wasm': 'skipped' };
  assert.deepEqual(judge('merge_group', cut, { release: 'true', exclude: '[{"shard":"any-1"}]' }), pass, 'release-only: the step below classifies it again');
  assert.deepEqual(judge('merge_group', { ...cut, runas: 'skipped' }, { release: 'true', exclude: '[{"shard":"any-1"}]' }), [1, '::error::runas: skipped']);
});
