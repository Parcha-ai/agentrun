// What counts as a release-only change (scripts/release-only.mjs): two real release commits do, a lockfile dependency bump
// does not, nor a release with one more dependency, one more resolution in the lockfile, or one source file beside its
// changelog. Then ci.yml: the plan leaves out only the any pool's shards and the three jobs that test code, and verify
// never counts a skipped job unless its own job classified the change as release-only.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { parse } from 'yaml';
import { testMatrix, testShards } from './ci-plan.mjs';
import { REQUIRED, SKIPPED, anyShards, classify, notReleasePath, releaseOnly, verifyVerdict } from './release-only.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const script = join(repo, 'scripts/release-only.mjs');
// The release commits' diffs are fixtures (scripts/fixtures/release-only/), so no test reads history or the network.
// Each is derived from a commit of this repository's history, every file of the diff kept with its git status and modes,
// and its text trimmed the same way on both sides, so the diff keeps the release's shape:
//   release-beta.81.json   f4aab706e20372acd49abda3abfd25b5fe377b6f, the 0.1.0-beta.81 release commit
//   release-beta.80.json   80381690ee003d7bb13051cae69d129d96b17476, the 0.1.0-beta.80 release commit
//   lockfile-bump.json     4c8eec6e0b988b2df964e231ffe1a539c86d4851, a lockfile dependency bump with its overrides
// - a package.json keeps its name, version and dependency sections: every @parcha/* entry, and one other per section
//   (and undici, which a test moves);
// - pnpm-lock.yaml keeps both YAML documents, every importer's @parcha/* workspace link, one other importer entry and one
//   package resolution (the bump: the overrides and the entries it changed, two at most per section);
// - a CHANGELOG keeps its head to its first entry, and the lines the release added before it, each line cut to 72 characters;
// - a version pin keeps its changed lines with one line before them (a pyproject.toml from its top);
// - a deleted changes/ fragment keeps its status alone, and the bump's files other than its lockfile their paths alone:
//   the classifier reads no more of them.
const RELEASES = { 'beta.81': 'release-beta.81', 'beta.80': 'release-beta.80' };
const LOCKFILE_BUMP = 'lockfile-bump';

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** A fixture's diff: `{ paths, diffOf }`, as gitDiff gives it for the commit the fixture was derived from. */
const commits = new Map();
function commit(name) {
  if (!commits.has(name)) {
    const { paths, files } = JSON.parse(readFileSync(join(repo, 'scripts/fixtures/release-only', `${name}.json`), 'utf8'));
    commits.set(name, { paths, diffOf: (path) => structuredClone(files[path]) });
  }
  return commits.get(name);
}

/** A commit's diff with some files' text after it replaced, or more paths added. */
function edited({ paths, diffOf }, edits) {
  const all = [...new Set([...paths, ...Object.keys(edits)])].sort();
  return { paths: all, diffOf: (path) => (edits[path] ? { ...(paths.includes(path) ? diffOf(path) : {}), ...edits[path] } : diffOf(path)) };
}

test('the beta.80 and beta.81 release commits are release-only, at their own version', async () => {
  for (const [name, fixture] of Object.entries(RELEASES)) {
    const { paths, diffOf } = commit(fixture);
    assert.ok(paths.includes('pnpm-lock.yaml') && paths.includes('packages/serve/package.json') && paths.includes('deploy/helm/agentrun/Chart.yaml'), name);
    assert.deepEqual(await classify(paths, diffOf), { release: true, version: `0.1.0-${name}` }, name);
    assert.equal(await releaseOnly(paths, diffOf), true, name);
  }
});

test('a lockfile dependency bump is not release-only', async () => {
  const { paths, diffOf } = commit(LOCKFILE_BUMP);
  assert.equal(await releaseOnly(paths, diffOf), false);
  // Its lockfile alone, beside a release, is not either: the lockfile is read, not trusted by its name.
  const release = commit(RELEASES['beta.81']);
  const bump = diffOf('pnpm-lock.yaml');
  const lockfile = release.diffOf('pnpm-lock.yaml');
  const resolved = lockfile.after.replace(/^(\s+version: )8\.18\.0$/m, '$18.18.1');
  assert.notEqual(resolved, lockfile.after, 'the edit applies');
  const verdict = await classify(...Object.values(edited(release, { 'pnpm-lock.yaml': { after: resolved } })));
  assert.deepEqual(verdict, { release: false, why: "pnpm-lock.yaml changes more than the @parcha/* workspace links' specifiers" });
  assert.deepEqual(await classify(['package.json', 'pnpm-lock.yaml'], (path) => (path === 'pnpm-lock.yaml' ? bump : release.diffOf(path))), { release: false, why: "pnpm-lock.yaml changes more than the @parcha/* workspace links' specifiers" });
});

test('a package.json that moves its version and adds a dependency, or moves a specifier outside @parcha/*, is not release-only', async () => {
  const release = commit(RELEASES['beta.81']);
  const manifest = release.diffOf('packages/serve/package.json');
  const added = JSON.parse(manifest.after);
  added.dependencies['left-pad'] = '1.3.0';
  const more = await classify(...Object.values(edited(release, { 'packages/serve/package.json': { after: `${JSON.stringify(added, null, 2)}\n` } })));
  assert.deepEqual(more, { release: false, why: 'packages/serve/package.json changes more than its version and @parcha/* specifiers' });
  const moved = JSON.parse(manifest.after);
  moved.dependencies.undici = '^8.15.0';
  const other = await classify(...Object.values(edited(release, { 'packages/serve/package.json': { after: `${JSON.stringify(moved, null, 2)}\n` } })));
  assert.deepEqual(other, { release: false, why: 'packages/serve/package.json changes the dependencies specifier of undici, which is not a @parcha/* package' });
  const elsewhere = JSON.parse(manifest.after);
  elsewhere.dependencies['@parcha/agentrun-dsl'] = '0.1.0-beta.79';
  const wrong = await classify(...Object.values(edited(release, { 'packages/serve/package.json': { after: `${JSON.stringify(elsewhere, null, 2)}\n` } })));
  assert.equal(wrong.release, false);
  assert.match(wrong.why, /moves @parcha\/agentrun-dsl from 0\.1\.0-beta\.80 to 0\.1\.0-beta\.79/);
});

test('a CHANGELOG with one source file beside it is not release-only, nor a diff that moves no version', async () => {
  const release = commit(RELEASES['beta.81']);
  const source = { status: 'M', modes: ['100644', '100644'], before: 'export const a = 1;\n', after: 'export const a = 2;\n' };
  const verdict = await classify(...Object.values(edited(release, { 'packages/serve/src/index.ts': source })));
  assert.deepEqual(verdict, { release: false, why: 'packages/serve/src/index.ts is not a release file' });
  const changelog = release.diffOf('CHANGELOG.md');
  assert.equal(await releaseOnly(['CHANGELOG.md', 'packages/serve/src/index.ts'], (path) => (path === 'CHANGELOG.md' ? changelog : source)), false);
  assert.deepEqual(await classify(['CHANGELOG.md'], () => changelog), { release: false, why: "the root package.json's version does not move: no release" });
  assert.equal(notReleasePath(['CHANGELOG.md', 'changes/x.md', 'deploy/fly/fly.toml', 'scripts/x.mjs']), 'scripts/x.mjs');
});

test('a release file changed the wrong way is not release-only: a fragment added, a changelog line dropped, a pin line beyond its version', async () => {
  const release = commit(RELEASES['beta.81']);
  const fragment = { status: 'A', modes: ['000000', '100644'], after: '---\npackages: repo\nkind: fix\n---\nA fix.\n' };
  assert.match((await classify(...Object.values(edited(release, { 'changes/new-fix.md': fragment })))).why, /changes\/new-fix\.md is a changelog fragment the diff adds/);
  const changelog = release.diffOf('packages/serve/CHANGELOG.md');
  const entry = changelog.before.split('\n').find((had) => had.startsWith('- '));
  const dropped = changelog.after.split('\n').filter((line) => line !== entry).join('\n');
  assert.notEqual(dropped, changelog.after);
  assert.match((await classify(...Object.values(edited(release, { 'packages/serve/CHANGELOG.md': { after: dropped } })))).why, /loses or changes lines/);
  const pin = release.diffOf('render.yaml');
  const beyond = pin.after.replace('agentrun-server:v0.1.0-beta.81', 'agentrun-server-next:v0.1.0-beta.81');
  assert.notEqual(beyond, pin.after);
  assert.match((await classify(...Object.values(edited(release, { 'render.yaml': { after: beyond } })))).why, /render\.yaml line \d+ changes more than a version/);
  const mode = { ...release.diffOf('deploy/fly/fly.toml'), modes: ['100644', '100755'] };
  assert.deepEqual(await classify(...Object.values(edited(release, { 'deploy/fly/fly.toml': mode }))), { release: false, why: 'deploy/fly/fly.toml changes its mode' });
});

test("verify's verdict on a release-only plan: its own classification, the any pool's shards cut and nothing more, every job left running green", () => {
  const expected = anyShards(repo);
  const ok = Object.fromEntries([...REQUIRED.map((job) => [job, 'success']), ...SKIPPED.map((job) => [job, 'skipped'])]);
  const release = { release: true, version: '0.1.0-beta.81' };
  assert.equal(verifyVerdict({ classification: release, exclude: expected, expected, results: ok }).pass, true);
  assert.equal(verifyVerdict({ classification: release, exclude: expected, expected, results: { ...ok, console: 'success' } }).pass, true, 'a left-out job that ran and passed');
  // A skipped job is never passing by itself: without this job's own release-only classification it fails.
  assert.deepEqual(verifyVerdict({ classification: { release: false, why: 'scripts/x.mjs is not a release file' }, exclude: expected, expected, results: ok }), { pass: false, say: "the plan said release-only, and verify's own classification says not: scripts/x.mjs is not a release file" });
  assert.equal(verifyVerdict({ classification: undefined, exclude: expected, expected, results: ok }).pass, false);
  assert.equal(verifyVerdict({ classification: release, exclude: [...expected, { shard: 'checks' }], expected, results: ok }).pass, false, 'the plan cut more than the any pool');
  assert.equal(verifyVerdict({ classification: release, exclude: [], expected, results: ok }).pass, false, 'the plan cut nothing, yet said release-only');
  for (const job of REQUIRED) for (const result of ['skipped', 'failure', 'cancelled', undefined]) {
    assert.equal(verifyVerdict({ classification: release, exclude: expected, expected, results: { ...ok, [job]: result } }).pass, false, `${job} ${result}`);
  }
  for (const job of SKIPPED) for (const result of ['failure', 'cancelled', undefined]) {
    assert.equal(verifyVerdict({ classification: release, exclude: expected, expected, results: { ...ok, [job]: result } }).pass, false, `${job} ${result}`);
  }
});

test('the command: the plan writes its outputs, and --verify classifies again and fails a change that is not release-only', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'release-only-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const write = (path, text) => writeFileSync(join(root, path), text);
  write('package.json', `${JSON.stringify({ name: 'w', private: true, version: '1.0.0-beta.1' }, null, 2)}\n`);
  write('CHANGELOG.md', '# Changelog\n');
  write('index.mjs', 'export const a = 1;\n');
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'base');
  write('package.json', `${JSON.stringify({ name: 'w', private: true, version: '1.0.0-beta.2' }, null, 2)}\n`);
  write('CHANGELOG.md', '# Changelog\n\n## 1.0.0-beta.2\n\n- A fix.\n');
  git(root, 'commit', '-q', '-am', 'release');
  const output = join(root, '.output');
  const env = { ...process.env, GITHUB_OUTPUT: output, PLAN: 'success', CHANGES: 'success', EXCLUDE: JSON.stringify(anyShards(repo)), RESULT: 'success', LEAN_SHARDS: 'success', POSTGRES: 'skipped', CONSOLE: 'skipped', IMPORT_WASM: 'skipped' };
  const run = (...args) => spawnSync(process.execPath, [script, '--base', 'HEAD^1', ...args], { cwd: root, env, encoding: 'utf8' });
  write('.output', '');
  assert.equal(run('--paths').status, 0);
  assert.equal(readFileSync(output, 'utf8'), 'candidate=true\n');
  write('.output', '');
  const plan = run();
  assert.equal(plan.status, 0, plan.stderr);
  assert.equal(plan.stdout, 'release-only: 1.0.0-beta.2\n');
  assert.equal(readFileSync(output, 'utf8'), `release_only=true\ntest_exclude=${JSON.stringify(anyShards(repo))}\n`);
  const verify = run('--verify');
  assert.equal(verify.status, 0, verify.stdout + verify.stderr);
  assert.equal(run('--verify', '--base', 'no-such-ref').status, 1, 'a diff verify cannot read is not release-only');
  // The same plan outputs and job results, on a change with a source file: verify's own classification fails it.
  write('index.mjs', 'export const a = 2;\n');
  git(root, 'commit', '-q', '-am', 'release and a change');
  git(root, 'reset', '-q', '--soft', 'HEAD~2');
  git(root, 'commit', '-q', '-m', 'release with a change');
  const mixed = run('--verify');
  assert.equal(mixed.status, 1);
  assert.equal(mixed.stdout, "the plan said release-only, and verify's own classification says not: index.mjs is not a release file\n");
  write('.output', '');
  assert.equal(run().status, 0);
  assert.equal(readFileSync(output, 'utf8'), 'release_only=false\ntest_exclude=[]\n');
});

const bash = (script, env) => spawnSync('bash', ['-e', '-c', script], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' }).status;

test("ci.yml: the plan leaves out the any pool's shards and the jobs that test code; verify accounts for a skip only through its own classification", () => {
  const workflow = parse(readFileSync(join(repo, '.github/workflows/ci.yml'), 'utf8'));
  const { jobs } = workflow;
  const plan = jobs.plan;
  assert.equal(plan.outputs.release_only, "${{ steps.classify.outputs.release_only == 'true' && 'true' || 'false' }}");
  assert.equal(plan.outputs.test_exclude, "${{ steps.classify.outputs.test_exclude || '[]' }}");
  const classifyStep = plan.steps.find((step) => step.id === 'classify');
  assert.equal(classifyStep.run, 'node scripts/release-only.mjs --base "$BASE"');
  // The test job's matrix loses the any pool's shards, each of them one of its own.
  assert.equal(jobs.test.strategy.matrix.exclude, '${{ fromJSON(needs.plan.outputs.test_exclude) }}');
  assert.ok(jobs.test.needs.includes('plan'));
  assert.equal(jobs.test.strategy.matrix.shard, '${{ fromJSON(needs.plan.outputs.test_shards) }}');
  const excluded = anyShards(repo).map(({ shard }) => shard);
  assert.deepEqual(testMatrix(testShards(repo)), ['checks', 'packages', 'source', ...excluded]);
  // serve-postgres and console are also left out of a pull request the changes job finds reaches neither (ci-changes.test.mjs).
  for (const job of SKIPPED) {
    assert.equal(jobs[job].if.split(' && ')[0], "needs.plan.outputs.release_only != 'true'", job);
    assert.ok([jobs[job].needs].flat().includes('plan'), job);
  }
  for (const job of ['build', 'test', 'test-lean', 'lean']) assert.ok(!/release_only/.test(jobs[job].if ?? ''), `${job} runs on a release-only change`);

  const verify = jobs.verify;
  assert.equal(verify.if, 'always()');
  assert.deepEqual(verify.needs, [...REQUIRED, ...SKIPPED]);
  const general = "needs.plan.outputs.release_only != 'true'", releasePath = "needs.plan.outputs.release_only == 'true'";
  assert.ok(verify.steps.every((step) => step.if === general || step.if === releasePath), 'every step is on one path or the other');
  const result = Object.fromEntries(verify.needs.map((job) => [job, `\${{ needs.${job}.result }}`]));
  // The general path: every needed job succeeded and the plan cut nothing. A skipped job, or a cut matrix, fails it.
  const [gate] = verify.steps.filter((step) => step.if === general);
  const names = Object.fromEntries(Object.entries(gate.env).map(([name, value]) => [value, name]));
  for (const job of verify.needs) assert.ok(names[result[job]], `the general path reads ${job}'s result`);
  assert.equal(gate.env.EXCLUDE, '${{ needs.plan.outputs.test_exclude }}');
  const green = Object.fromEntries([...verify.needs.map((job) => [names[result[job]], 'success']), ['EXCLUDE', '[]']]);
  assert.equal(bash(gate.run, green), 0, 'all green passes');
  for (const job of verify.needs) for (const value of ['skipped', 'failure', 'cancelled', '']) {
    assert.notEqual(bash(gate.run, { ...green, [names[result[job]]]: value }), 0, `${job} ${value || 'empty'} fails the general path`);
  }
  assert.notEqual(bash(gate.run, { ...green, EXCLUDE: JSON.stringify(anyShards(repo)) }), 0, 'a cut matrix fails the general path');
  // The release-only path: this job checks the change out and runs the classification itself, with every result.
  const own = verify.steps.filter((step) => step.if === releasePath);
  assert.ok(own.some((step) => /^actions\/checkout@/.test(step.uses ?? '')), 'verify checks the change out in its own job');
  const base = own.find((step) => step.id === 'base');
  assert.equal(base.run, plan.steps.find((step) => step.id === 'base').run, 'from the base the plan read');
  const check = own.at(-1);
  assert.equal(check.run, 'node scripts/release-only.mjs --base "$BASE" --verify');
  assert.equal(check.env.BASE, '${{ steps.base.outputs.sha }}');
  assert.equal(check.env.EXCLUDE, '${{ needs.plan.outputs.test_exclude }}');
  const read = { PLAN: 'plan', CHANGES: 'changes', RESULT: 'test', LEAN_SHARDS: 'test-lean', POSTGRES: 'serve-postgres', CONSOLE: 'console', IMPORT_WASM: 'import-wasm' };
  for (const [name, job] of Object.entries(read)) assert.equal(check.env[name], result[job], `${name} is ${job}'s result`);
});
