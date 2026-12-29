// release-cut.mjs: the release commit made in release-cut.yml's run, on the main commit the merge queue proved. No network: GitHub is
// a fake, and the repositories are throwaway ones, but for the golden test, which reads this repository's own history when it has it.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { bumpText, commitsSinceRelease, createCommitOnGitHub, cutRunning, earlierLauncherTag, forgetReleasesAfter, githubSaid, launcherTag, cutAfter, cutAlone, cutFiles, cutHere, cutMessage, cutOutputs, cutVerdict, nextBeta, nextPatch, newerLaunchers, NEWER_READ_RETRY_MS, NEWER_READ_TRIES, post, prepareCut, publishCut, runningCut, PUBLISH_STEPS, RELEASE_WAIT_MS, summary, UNFINISHED_RUN_STATUSES, UPLOAD_JOBS, waitForOlderLaunchers, waitForRelease, waitForUploads, withReleasedSections, writeCut } from './release-cut.mjs';

const here = join(dirname(fileURLToPath(import.meta.url)), '..');
const A = 'a'.repeat(40);
const green = { pass: true, run: 5, event: 'merge_group', checks: ['verify', 'lean'] };

test('the next beta, and the next patch of a version line of its own', () => {
  assert.equal(nextBeta('0.1.0-beta.80'), '0.1.0-beta.81');
  assert.equal(nextBeta('0.1.0-beta.9'), '0.1.0-beta.10');
  assert.throws(() => nextBeta('0.1.0'), /not a beta version/);
  assert.throws(() => nextBeta('0.1.0-rc.1'), /not a beta version/);
  assert.equal(nextPatch('0.4.47'), '0.4.48');
  assert.equal(nextPatch('0.3.9'), '0.3.10');
  assert.throws(() => nextPatch('0.1.11.dev0'), /not an x\.y\.z version/);
});

test('a cut runs only from a commit on main whose merge queue run passed', () => {
  const ok = { sha: A, onMain: true, ci: green };
  assert.deepEqual(cutVerdict(ok), { pass: true });
  assert.match(cutVerdict({ ...ok, sha: 'main' }).reason, /not a commit sha/);
  assert.match(cutVerdict({ ...ok, onMain: false }).reason, /a{40} is not on main/);
  assert.match(cutVerdict({ ...ok, ci: { pass: false, reason: 'ci.yml merge queue run 5: verify is failure' } }).reason, /no passing CI run to vouch for it: ci\.yml merge queue run 5: verify is failure/);
  assert.match(cutVerdict({ ...ok, ci: { pass: false, reason: `ci.yml has no merge queue run and no push run on main for ${A}` } }).reason, /no merge queue run/, 'a missing run');
  assert.match(cutVerdict({ ...ok, ci: undefined }).reason, /could not be read/);
});

test('the bump moves the release\'s version lines and nothing else', () => {
  const moves = { workspace: ['0.1.0-beta.80', '0.1.0-beta.81'], own: ['0.4.48', '0.4.49'] };
  const launcher = '{\n  "name": "@parcha/agentrun",\n  "version": "0.4.48",\n  "dependencies": {\n    "@parcha/agentrun-serve": "0.1.0-beta.80",\n    "other": "0.1.0-beta.80"\n  },\n  "agentrun": {\n    "hostedServeFloor": "0.1.0-beta.80"\n  }\n}\n';
  assert.equal(bumpText('packages/agentrun/package.json', launcher, moves),
    '{\n  "name": "@parcha/agentrun",\n  "version": "0.4.49",\n  "dependencies": {\n    "@parcha/agentrun-serve": "0.1.0-beta.81",\n    "other": "0.1.0-beta.80"\n  },\n  "agentrun": {\n    "hostedServeFloor": "0.1.0-beta.80"\n  }\n}\n',
    'the hosted floor and a package that is not ours keep their versions');
  assert.equal(bumpText('packages/dsl/package.json', '{\n  "version": "0.1.0-beta.80",\n  "x": "0.4.48"\n}\n', { workspace: moves.workspace }), '{\n  "version": "0.1.0-beta.81",\n  "x": "0.4.48"\n}\n');
  assert.equal(bumpText('pnpm-lock.yaml', "  '@parcha/agentrun-dsl':\n    specifier: 0.1.0-beta.80\n    version: link:../dsl\n  left-pad@0.1.0-beta.80:\n    version: 0.1.0-beta.80\n", moves),
    "  '@parcha/agentrun-dsl':\n    specifier: 0.1.0-beta.81\n    version: link:../dsl\n  left-pad@0.1.0-beta.80:\n    version: 0.1.0-beta.80\n", 'only the workspace specifiers');
  assert.equal(bumpText('deploy/helm/agentrun/Chart.yaml', 'version: 0.1.0-beta.80\nappVersion: "0.1.0-beta.80"\nkubeVersion: 0.1.0-beta.800\n', moves),
    'version: 0.1.0-beta.81\nappVersion: "0.1.0-beta.81"\nkubeVersion: 0.1.0-beta.800\n', 'a whole version only');
  assert.equal(bumpText('render.yaml', 'image: ghcr.io/parcha-ai/agentrun-server:v0.1.0-beta.80\n', moves), 'image: ghcr.io/parcha-ai/agentrun-server:v0.1.0-beta.81\n');
  const pyproject = '[project]\nname = "parcha-agentrun"\nversion = "0.3.45"\nrequires = "x==0.3.45"\n';
  assert.equal(bumpText('python/pyproject.toml', pyproject, moves), pyproject, 'the client moves only when it is stale');
  assert.equal(bumpText('python/pyproject.toml', pyproject, { ...moves, python: ['0.3.45', '0.3.46'] }), pyproject.replace('version = "0.3.45"', 'version = "0.3.46"'));
  assert.equal(bumpText('python/agentrun/__init__.py', '__version__ = "0.3.45"\n', { ...moves, python: ['0.3.45', '0.3.46'] }), '__version__ = "0.3.46"\n');
});

/** A throwaway repository with the shape the cut reads: a workspace, the launcher on its own line, a chart, a lockfile, a client. */
function repository(t) {
  const dir = mkdtempSync(join(tmpdir(), 'release-cut-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'r', GIT_AUTHOR_EMAIL: 'r@example.invalid', GIT_COMMITTER_NAME: 'r', GIT_COMMITTER_EMAIL: 'r@example.invalid' };
  const git = (...args) => execFileSync('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], { cwd: dir, env, encoding: 'utf8' }).trim();
  const write = (path, text) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); };
  const commit = (message, files = {}) => {
    for (const [path, text] of Object.entries(files)) { if (text === null) rmSync(join(dir, path)); else write(path, text); }
    git('add', '-A');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  const json = value => `${JSON.stringify(value, null, 2)}\n`;
  git('init', '-q', '-b', 'main');
  const v = '0.1.0-beta.13';
  commit('release: 0.1.0-beta.13', {
    'package.json': json({ name: 'workspace', private: true, version: v }),
    'packages/dsl/package.json': json({ name: '@parcha/agentrun-dsl', version: v }),
    'packages/dsl/CHANGELOG.md': '# Changelog\n\n## Unreleased\n',
    'packages/agentrun/package.json': json({ name: '@parcha/agentrun', version: '0.4.1', dependencies: { '@parcha/agentrun-serve': v }, agentrun: { hostedServeFloor: v } }),
    'pnpm-lock.yaml': `importers:\n  packages/agentrun:\n    dependencies:\n      '@parcha/agentrun-serve':\n        specifier: ${v}\n        version: link:../serve\n`,
    'deploy/helm/agentrun/Chart.yaml': `version: ${v}\nappVersion: "${v}"\n`,
    'python/pyproject.toml': '[project]\nname = "parcha-agentrun"\nversion = "0.3.4"\n',
    'python/agentrun/__init__.py': '__version__ = "0.3.4"\n',
    'python/agentrun/_client.py': 'START = 1\n',
    'CHANGELOG.md': '# Changelog\n\n## Unreleased\n\n## 0.1.0-beta.13 (2026-11-30)\n\n- Older.\n',
    'changes/README.md': 'How to add a change.\n',
    'src/a.js': 'a\n',
  });
  git('tag', 'v0.1.0-beta.13');
  const sha = commit('fix: two changes (#2)', {
    'changes/a-fix.md': '---\npackages: repo\nkind: fix\n---\nA fix.\n',
    'changes/dsl-feature.md': '---\npackages: @parcha/agentrun-dsl\nkind: feature\n---\nA DSL feature.\n',
    'src/a.js': 'a, fixed\n',
    'python/agentrun/_client.py': 'START = 2\n',
  });
  return { dir, git, commit, write, sha };
}

const fake = ({ contained = true, ci = green } = {}) => ({
  readMain: async ({ sha }) => (typeof contained === 'function' ? contained(sha) : contained),
  readCi: async () => ci,
});

test('the cut is one commit on the proven sha, tagged here only: the version lines, the fold, and nothing else', async t => {
  const repo = repository(t);
  const cut = await prepareCut({ root: repo.dir, sha: repo.sha, date: '2026-12-02', when: '2026-12-02T10:00:00Z', ...fake() });
  assert.equal(cut.tag, 'v0.1.0-beta.14');
  assert.equal(cut.previous, 'v0.1.0-beta.13');
  assert.equal(repo.git('rev-parse', 'v0.1.0-beta.14^{commit}'), cut.commit);
  assert.equal(repo.git('rev-list', '--parents', '-n', '1', cut.commit), `${cut.commit} ${repo.sha}`, 'its one parent is the proven commit');
  assert.equal(repo.git('rev-parse', 'main'), repo.sha, 'main does not move');
  assert.equal(repo.git('status', '--porcelain'), '', 'the working tree and index are untouched');
  assert.equal(repo.git('log', '-1', '--format=%an <%ae>%n%B', cut.commit), `github-actions[bot] <41898282+github-actions[bot]@users.noreply.github.com>\n${cutMessage('0.1.0-beta.14', repo.sha).trim()}`);
  assert.deepEqual(repo.git('diff', '--name-status', repo.sha, cut.commit).split('\n'), [
    'M\tCHANGELOG.md', 'D\tchanges/a-fix.md', 'D\tchanges/dsl-feature.md', 'M\tdeploy/helm/agentrun/Chart.yaml', 'M\tpackage.json',
    'M\tpackages/agentrun/package.json', 'M\tpackages/dsl/CHANGELOG.md', 'M\tpackages/dsl/package.json', 'M\tpnpm-lock.yaml',
    'M\tpython/agentrun/__init__.py', 'M\tpython/pyproject.toml',
  ], 'the client changed since beta.13 and kept its version: it moves');
  assert.match(repo.git('show', `${cut.commit}:python/pyproject.toml`), /version = "0\.3\.5"/);
  assert.match(repo.git('show', `${cut.commit}:CHANGELOG.md`), /## Unreleased\n\n## 0\.1\.0-beta\.14 \(2026-12-02\)\n\n- A fix\. <!-- changes\/a-fix\.md -->/);
  assert.match(repo.git('show', `${cut.commit}:packages/agentrun/package.json`), /"version": "0\.4\.2"[\s\S]*"@parcha\/agentrun-serve": "0\.1\.0-beta\.14"[\s\S]*"hostedServeFloor": "0\.1\.0-beta\.13"/);
  // The gate's own check, on the local tag, against the proven parent: only the release's own files.
  const gated = execFileSync(process.execPath, [join(here, 'scripts/release-gated-cut.mjs'), '--tag', cut.tag, '--cut', repo.sha], { cwd: repo.dir, encoding: 'utf8', env: { ...process.env, GITHUB_REPOSITORY: '', GITHUB_STEP_SUMMARY: '' } });
  assert.match(gated, /differ only in the release's own files/);
  const said = await summary({ root: repo.dir, tag: cut.tag, parent: repo.sha, version: cut.version });
  assert.match(said, /## v0\.1\.0-beta\.14, cut from a{0}[0-9a-f]{40}/);
  assert.match(said, /-version: 0\.1\.0-beta\.13\n-appVersion: "0\.1\.0-beta\.13"\n\+version: 0\.1\.0-beta\.14/);
  assert.match(said, /### Fragments folded \(2\)\n\n- `changes\/a-fix\.md`\n- `changes\/dsl-feature\.md`/);
  assert.match(said, /### packages\/dsl\/CHANGELOG\.md\n\n## 0\.1\.0-beta\.14 \(2026-12-02\)\n\n- A DSL feature\./);
});

test('the same commit and date give the same tree, and a commit whose fragments a release shipped is not cut again', async t => {
  const repo = repository(t);
  const first = await cutFiles({ root: repo.dir, sha: repo.sha, date: '2026-12-02' });
  const again = await cutFiles({ root: repo.dir, sha: repo.sha, date: '2026-12-02' });
  const message = cutMessage(first.version, repo.sha);
  const a = await writeCut({ root: repo.dir, sha: repo.sha, files: first.files, message, when: '2026-12-02T10:00:00Z' });
  const b = await writeCut({ root: repo.dir, sha: repo.sha, files: again.files, message, when: '2026-12-02T10:00:00Z' });
  assert.deepEqual(a, b);
  const later = await cutFiles({ root: repo.dir, sha: repo.sha, date: '2026-12-03' });
  assert.notEqual((await writeCut({ root: repo.dir, sha: repo.sha, files: later.files, message, when: '2026-12-02T10:00:00Z' })).tree, a.tree, 'the date is the fold\'s, and goes in the changelogs');
  await prepareCut({ root: repo.dir, sha: repo.sha, date: '2026-12-02', when: '2026-12-02T10:00:00Z', ...fake() });
  const tags = repo.git('tag', '--list');
  const rerun = await prepareCut({ root: repo.dir, sha: repo.sha, date: '2026-12-02', when: '2026-12-02T10:00:00Z', ...fake() });
  assert.equal(rerun.skip, true, 'its own tag is the previous release now, and shipped every fragment');
  assert.match(rerun.reason, /has no changes\/ fragment that v0\.1\.0-beta\.14 did not ship: nothing to release/);
  assert.equal(repo.git('tag', '--list'), tags, 'nothing is tagged');
});

test('each refusal stops the cut before anything is written or tagged', async t => {
  const repo = repository(t);
  const tags = () => repo.git('tag', '--list');
  const cut = changes => prepareCut({ root: repo.dir, sha: repo.sha, date: '2026-12-02', when: '2026-12-02T10:00:00Z', ...fake(changes) });
  await assert.rejects(cut({ contained: false }), /is not on main: a release is cut from a commit main has/);
  await assert.rejects(cut({ ci: { pass: false, reason: 'ci.yml merge queue run 5: verify is failure' } }), /no passing CI run to vouch for it: ci\.yml merge queue run 5: verify is failure/);
  await assert.rejects(cut({ ci: { pass: false, reason: 'ci.yml has no merge queue run and no push run on main for x' } }), /no passing CI run/);
  await assert.rejects(prepareCut({ root: repo.dir, sha: 'f'.repeat(40), date: '2026-12-02', ...fake() }), /is not a commit here/);
  assert.deepEqual(tags().split('\n'), ['v0.1.0-beta.13'], 'no tag was made');
});

test('a checkout with no main refuses to cut: it could not tell a tag cut off main from a release on main', async t => {
  const repo = repository(t);
  repo.git('branch', '-m', 'main', 'trunk');
  await assert.rejects(cutFiles({ root: repo.dir, sha: repo.sha, date: '2026-12-02' }), /this checkout has no main \(refs\/heads\/main or refs\/remotes\/origin\/main\)/);
});

test('a main commit with no fragment is not cut', async t => {
  const repo = repository(t);
  const bare = repo.commit('docs: no change to release', { 'changes/a-fix.md': null, 'changes/dsl-feature.md': null });
  const asked = [];
  const said = await prepareCut({ root: repo.dir, sha: bare, date: '2026-12-02', when: '2026-12-02T10:00:00Z', readMain: async () => { asked.push('main'); return true; }, readCi: async () => { asked.push('ci'); return green; } });
  assert.deepEqual(asked, [], 'nothing is read from GitHub');
  assert.equal(said.skip, true);
  assert.match(said.reason, /has no changes\/ fragment that v0\.1\.0-beta\.13 did not ship/);
  assert.deepEqual(repo.git('tag', '--list').split('\n'), ['v0.1.0-beta.13']);
});

test('the merge queue\'s local cut is the tree release-cut.yml\'s checked cut makes, read from nothing on GitHub, and says its tree', async t => {
  const repo = repository(t);
  const here = await cutHere({ root: repo.dir, sha: repo.sha, date: '2026-12-02', when: '2026-12-02T09:00:00Z' });
  assert.equal(here.tag, 'v0.1.0-beta.14');
  assert.equal(repo.git('rev-parse', 'v0.1.0-beta.14^{tree}'), here.tree);
  repo.git('tag', '-d', 'v0.1.0-beta.14');
  const asked = [];
  const checked = await prepareCut({ root: repo.dir, sha: repo.sha, date: '2026-12-02', when: '2026-12-02T10:00:00Z', readMain: async () => { asked.push('main'); return true; }, readCi: async () => { asked.push('ci'); return green; } });
  assert.deepEqual(asked, ['main', 'ci']);
  assert.equal(checked.tree, here.tree, 'the same tree: the queue\'s archives are the release\'s');
  assert.notEqual(checked.commit, here.commit, 'another time, another commit: the artifact is named for the tree');
  assert.equal(cutOutputs(here), `tag=v0.1.0-beta.14\ncommit=${here.commit}\nparent=${repo.sha}\ntree=${here.tree}\nprevious=v0.1.0-beta.13`);
  assert.match(cutOutputs({ ...here, previous: null }), /\nprevious=$/, 'no release before it: empty');
  repo.git('tag', '-d', 'v0.1.0-beta.14');
  await assert.rejects(cutHere({ root: repo.dir, sha: repo.sha, date: '2026-12-02', when: '2026-12-02T09:00:00Z', check: async () => { throw new Error('refused'); } }), /refused/);
  assert.deepEqual(repo.git('tag', '--list').split('\n'), ['v0.1.0-beta.13'], 'a refused cut tags nothing');
});

test('consecutive cuts off main: main never has a release commit, and each cut moves on from the last tag', async t => {
  const repo = repository(t);
  const first = await prepareCut({ root: repo.dir, sha: repo.sha, date: '2026-12-02', when: '2026-12-02T10:00:00Z', ...fake() });
  assert.equal(first.tag, 'v0.1.0-beta.14');
  // main moves on without the release commit: one more fix, its fragment, and the fragments beta.14 folded still on main.
  const next = repo.commit('fix: one more (#3)', { 'changes/b-fix.md': '---\npackages: repo\nkind: fix\n---\nAnother fix.\n', 'src/a.js': 'a, fixed twice\n' });
  assert.equal(JSON.parse(repo.git('show', `${next}:package.json`)).version, '0.1.0-beta.13', 'main still says the old version');
  const second = await prepareCut({ root: repo.dir, sha: next, date: '2026-12-03', when: '2026-12-03T10:00:00Z', ...fake() });
  assert.equal(second.tag, 'v0.1.0-beta.15');
  assert.equal(second.previous, 'v0.1.0-beta.14');
  assert.deepEqual(second.folded, ['changes/b-fix.md'], 'the fragments beta.14 shipped are not folded again');
  assert.equal(repo.git('rev-list', '--parents', '-n', '1', second.commit), `${second.commit} ${next}`);
  assert.deepEqual(repo.git('diff', '--name-status', next, second.commit).split('\n').filter(line => line.includes('changes/')), ['D\tchanges/a-fix.md', 'D\tchanges/b-fix.md', 'D\tchanges/dsl-feature.md'], 'every fragment goes');
  const changelog = repo.git('show', `${second.commit}:CHANGELOG.md`);
  assert.match(changelog, /## Unreleased\n\n## 0\.1\.0-beta\.15 \(2026-12-03\)\n\n- Another fix\. <!-- changes\/b-fix\.md -->\n\n## 0\.1\.0-beta\.14 \(2026-12-02\)\n\n- A fix\. <!-- changes\/a-fix\.md -->/, 'beta.14\'s section is carried from its tag');
  assert.equal(changelog.match(/A fix\./g).length, 1);
  assert.match(repo.git('show', `${second.commit}:packages/dsl/CHANGELOG.md`), /## 0\.1\.0-beta\.14 \(2026-12-02\)\n\n- A DSL feature\./);
  assert.match(repo.git('show', `${second.commit}:package.json`), /"version": "0\.1\.0-beta\.15"/);
  assert.match(repo.git('show', `${second.commit}:packages/agentrun/package.json`), /"version": "0\.4\.3"[\s\S]*"@parcha\/agentrun-serve": "0\.1\.0-beta\.15"/, 'the launcher moves on from the tag\'s, not main\'s');
  assert.match(repo.git('show', `${second.commit}:python/pyproject.toml`), /version = "0\.3\.5"/, 'the client did not change since beta.14: it keeps beta.14\'s version');
  const gated = execFileSync(process.execPath, [join(here, 'scripts/release-gated-cut.mjs'), '--tag', second.tag, '--cut', next], { cwd: repo.dir, encoding: 'utf8', env: { ...process.env, GITHUB_REPOSITORY: '', GITHUB_STEP_SUMMARY: '' } });
  assert.match(gated, /differ only in the release's own files/, 'the release gate holds the second cut to its parent too');
});

test('a held package\'s notes a cut off main folded into its Unreleased section stay there in the next cut, and open its first published section', async t => {
  const repo = repository(t);
  const held = repo.commit('feat: a held client (#4)', {
    'packages/client/package.json': `${JSON.stringify({ name: '@parcha/agentrun-client', private: true, version: '0.1.0-beta.13' }, null, 2)}\n`,
    'packages/client/CHANGELOG.md': '# Changelog\n\n## Unreleased\n',
    'changes/client-start.md': '---\npackages: @parcha/agentrun-client\nkind: feature\n---\nThe client starts.\n',
  });
  const first = await prepareCut({ root: repo.dir, sha: held, date: '2026-12-02', when: '2026-12-02T10:00:00Z', ...fake() });
  const note = /## Unreleased\n\n- The client starts\. <!-- changes\/client-start\.md -->/;
  assert.match(repo.git('show', `${first.commit}:packages/client/CHANGELOG.md`), note, 'held: the fold leaves it under Unreleased, on the tag alone');
  const next = repo.commit('fix: one more (#5)', { 'changes/b-fix.md': '---\npackages: repo\nkind: fix\n---\nAnother fix.\n' });
  const second = await prepareCut({ root: repo.dir, sha: next, date: '2026-12-03', when: '2026-12-03T10:00:00Z', ...fake() });
  assert.ok(!second.folded.includes('changes/client-start.md'), 'beta.14 shipped the fragment');
  assert.match(repo.git('show', `${second.commit}:packages/client/CHANGELOG.md`), note, 'the next cut keeps the tag\'s Unreleased notes');
  const out = repo.commit('feat: publish the client (#6)', {
    'packages/client/package.json': `${JSON.stringify({ name: '@parcha/agentrun-client', version: '0.1.0-beta.13' }, null, 2)}\n`,
    'changes/client-out.md': '---\npackages: @parcha/agentrun-client\nkind: feature\n---\nThe client is published.\n',
  });
  const third = await prepareCut({ root: repo.dir, sha: out, date: '2026-12-04', when: '2026-12-04T10:00:00Z', ...fake() });
  const published = repo.git('show', `${third.commit}:packages/client/CHANGELOG.md`);
  assert.match(published, /## Unreleased\n\n## 0\.1\.0-beta\.16 \(2026-12-04\)\n[\s\S]*The client starts\.[\s\S]*The client is published\./, 'its first published section lists every note it had held');
  assert.equal(published.match(/The client starts\./g).length, 1);
});

test('the tag\'s Unreleased section is taken when it adds lines to the commit\'s, kept when the commit\'s holds it, and refused when neither holds the other', () => {
  const main = '# Changelog\n\n## Unreleased\n\n- Kept.\n\n## 0.1.0-beta.13 (2026-11-30)\n\n- Older.\n';
  const tag = '# Changelog\n\n## Unreleased\n\n- Kept.\n- Held at the tag.\n\n## 0.1.0-beta.13 (2026-11-30)\n\n- Older.\n';
  assert.equal(withReleasedSections(main, tag), tag);
  assert.equal(withReleasedSections(main, main), main);
  assert.equal(withReleasedSections(tag, main), tag, 'the commit\'s section already holds every line of the tag\'s');
  const other = tag.replace('- Kept.\n', '');
  assert.throws(() => withReleasedSections(main, other, 'packages/x/CHANGELOG.md'), /^Error: packages\/x\/CHANGELOG\.md: the release tag's Unreleased section is not this commit's with lines added/);
});

/** A fake GitHub: answers each request by its method and path, records them, and makes objects with git's own hashes. */
function github(repo, { tree, commitSha, ref, dispatch } = {}) {
  const calls = [];
  const fetchImpl = async (url, { method = 'GET', body } = {}) => {
    const path = new URL(url).pathname.replace('/repos/o/r/', '');
    const sent = body ? JSON.parse(body) : undefined;
    calls.push({ method, path, sent });
    const ok = value => ({ ok: true, status: value === null ? 204 : 201, json: async () => value });
    if (path === 'git/blobs') return ok({ sha: execFileSync('git', ['hash-object', '--stdin'], { cwd: repo.dir, input: Buffer.from(sent.content, 'base64') }).toString().trim() });
    if (path === 'git/trees') return ok({ sha: tree ?? repo.git('rev-parse', `${calls.find(call => call.path === 'git/commits')?.sent?.tree ?? 'v0.1.0-beta.14'}^{tree}`) });
    if (path === 'git/commits') return ok({ sha: commitSha ?? repo.git('rev-parse', 'v0.1.0-beta.14^{commit}'), tree: { sha: sent.tree }, parents: sent.parents.map(sha => ({ sha })) });
    if (path === 'git/refs') return (Array.isArray(ref) ? ref.shift() : ref) ?? ok({ ref: sent.ref });
    if (path === 'git/ref/tags/v0.1.0-beta.14') return ok({ object: { sha: repo.git('rev-parse', 'v0.1.0-beta.14^{commit}') } });
    if (path === 'actions/workflows/release.yml/dispatches') return dispatch ?? ok(null);
    return { ok: false, status: 404 };
  };
  return { calls, fetchImpl };
}

test('publishing creates the checked commit on GitHub, then the tag at it, then dispatches the release at the tag', async t => {
  const repo = repository(t);
  const cut = await prepareCut({ root: repo.dir, sha: repo.sha, date: '2026-12-02', when: '2026-12-02T10:00:00Z', ...fake() });
  const { calls, fetchImpl } = github(repo);
  const made = await publishCut({ root: repo.dir, tag: cut.tag, repository: 'o/r', token: 't', fetchImpl, wait: async () => {}, log: () => {} });
  assert.deepEqual(made, { commit: cut.commit, tree: cut.tree, parent: repo.sha });
  const order = calls.map(call => `${call.method} ${call.path}`);
  assert.deepEqual(order.slice(-4), ['POST git/trees', 'POST git/commits', 'POST git/refs', 'POST actions/workflows/release.yml/dispatches']);
  assert.equal(order.filter(line => line === 'POST git/blobs').length, 9, 'one blob for each file changed or added; the deleted fragments are tree entries with no sha');
  const tree = calls.find(call => call.path === 'git/trees').sent;
  assert.equal(tree.base_tree, repo.git('rev-parse', `${repo.sha}^{tree}`));
  assert.deepEqual(tree.tree.filter(entry => entry.sha === null).map(entry => entry.path), ['changes/a-fix.md', 'changes/dsl-feature.md']);
  const commit = calls.find(call => call.path === 'git/commits').sent;
  assert.deepEqual(commit.parents, [repo.sha]);
  assert.equal(commit.message, cutMessage('0.1.0-beta.14', repo.sha));
  // git 2.45 and later write UTC as Z in %aI, earlier ones as +00:00: either is the same date at the same offset.
  const { date, ...who } = commit.author;
  assert.deepEqual(who, { name: 'github-actions[bot]', email: '41898282+github-actions[bot]@users.noreply.github.com' });
  assert.match(date, /^2026-12-02T10:00:00(Z|\+00:00)$/);
  assert.deepEqual(calls.find(call => call.path === 'git/refs').sent, { ref: 'refs/tags/v0.1.0-beta.14', sha: cut.commit });
  assert.deepEqual(calls.at(-1).sent, { ref: 'v0.1.0-beta.14', inputs: { tag: 'v0.1.0-beta.14' } });
});

test('publishing tags nothing when GitHub\'s tree is not the checked one, and never moves a tag that exists elsewhere', async t => {
  const repo = repository(t);
  const cut = await prepareCut({ root: repo.dir, sha: repo.sha, date: '2026-12-02', when: '2026-12-02T10:00:00Z', ...fake() });
  const quiet = { root: repo.dir, tag: cut.tag, repository: 'o/r', token: 't', wait: async () => {}, log: () => {} };
  const wrong = github(repo, { tree: 'e'.repeat(40) });
  await assert.rejects(publishCut({ ...quiet, fetchImpl: wrong.fetchImpl }), /not the checked tree .*nothing is tagged/);
  assert.ok(!wrong.calls.some(call => call.path === 'git/refs' || call.path.endsWith('dispatches')));
  // A re-run: the tag is there at this commit already, so the release is dispatched again.
  const rerun = github(repo, { ref: { ok: false, status: 422 } });
  await publishCut({ ...quiet, fetchImpl: rerun.fetchImpl });
  assert.ok(rerun.calls.at(-1).path.endsWith('dispatches'));
  // A tag of that name at another commit is never moved.
  const taken = github(repo, { ref: { ok: false, status: 422 }, commitSha: 'd'.repeat(40) });
  await assert.rejects(publishCut({ ...quiet, fetchImpl: taken.fetchImpl }), /exists on GitHub at [0-9a-f]{40}, not at d{40}: a tag is never moved/);
  assert.ok(!taken.calls.some(call => call.path.endsWith('dispatches')));
});

test('a tag POST that GitHub answered 5xx is tried again, and a tag that try made is taken; a failed dispatch says to dispatch by hand', async t => {
  const repo = repository(t);
  const cut = await prepareCut({ root: repo.dir, sha: repo.sha, date: '2026-12-02', when: '2026-12-02T10:00:00Z', ...fake() });
  const quiet = { root: repo.dir, tag: cut.tag, repository: 'o/r', token: 't', log: () => {} };
  const waits = [];
  // The first POST made the tag and then answered 502; the second finds it there, at this commit.
  const flaky = github(repo, { ref: [{ ok: false, status: 502 }, { ok: false, status: 422 }] });
  await publishCut({ ...quiet, fetchImpl: flaky.fetchImpl, wait: async ms => { waits.push(ms); } });
  assert.deepEqual(flaky.calls.filter(call => call.path === 'git/refs').length, 2, 'the tag POST is tried again after a 502');
  assert.deepEqual(waits, [10_000]);
  assert.ok(flaky.calls.at(-1).path.endsWith('dispatches'), 'and the release is dispatched');
  // The tag is made and the dispatch fails: not retried (a 5xx may have started a run), and the error names the tag and the hand dispatch.
  const down = github(repo, { dispatch: { ok: false, status: 503 } });
  await assert.rejects(publishCut({ ...quiet, fetchImpl: down.fetchImpl, wait: async () => {} }),
    /v0\.1\.0-beta\.14 is created at [0-9a-f]{40}, but dispatching Publish verified beta failed \(GitHub answered 503 for POST [^)]*\)\. If the Actions tab shows no release run of v0\.1\.0-beta\.14, dispatch Publish verified beta with the ref and the tag input set to v0\.1\.0-beta\.14\. Do not cut again/);
  assert.equal(down.calls.filter(call => call.path.endsWith('dispatches')).length, 1, 'a failed dispatch is never sent twice');
});

// A cut failed on 2026-12-04 at "GitHub answered 422 for POST repos/…/git/trees" and nothing more: the reason GitHub gave was dropped.
test('a POST GitHub refuses names what GitHub said: its message and each of its errors', async () => {
  const answers = list => { const calls = []; return { calls, fetchImpl: async (url, options) => { calls.push(url); return list.shift(); } }; };
  const tree = answers([Response.json({ message: 'Invalid tree info', errors: ['tree.path contains a malformed path component', { resource: 'Tree', field: 'path', code: 'invalid' }] }, { status: 422 })]);
  const refused = await post('repos/o/r/git/trees', {}, { token: 't', fetchImpl: tree.fetchImpl, wait: async () => {} }).catch(error => error);
  assert.equal(refused.message, `GitHub answered 422 for POST repos/o/r/git/trees: Invalid tree info (tree.path contains a malformed path component; Tree path invalid)`);
  assert.equal(refused.status, 422);
  assert.equal(tree.calls.length, 1, 'a 422 about the request itself is not tried again');
  // Three 5xx answers with no body, or with a page that is not JSON, read as before.
  const waits = [];
  const down = answers([new Response(null, { status: 502 }), new Response('<html>busy</html>', { status: 503 }), new Response(null, { status: 503 })]);
  await assert.rejects(post('repos/o/r/git/blobs', {}, { fetchImpl: down.fetchImpl, wait: async ms => { waits.push(ms); } }), error => error.message === 'GitHub answered 503 for POST repos/o/r/git/blobs' && error.status === 503);
  assert.deepEqual(waits, [10_000, 10_000]);
  assert.equal(await githubSaid(Response.json({ message: 'Not Found', documentation_url: 'https://docs.github.com' }, { status: 404 })), ': Not Found');
  assert.equal(await githubSaid(Response.json({ errors: [{ message: 'only a message' }] }, { status: 422 })), ': (only a message)');
  assert.equal(await githubSaid({ ok: false, status: 'TimeoutError' }), '', 'no answer at all says nothing more');
  assert.equal((await githubSaid(Response.json({ message: 'x'.repeat(5000) }, { status: 422 }))).length, 1000, 'a long answer is cut at 1000 characters');
});

// Five cuts in December 2026 failed at the tree or the commit: GitHub could not find the blob or the tree it had just made.
test('a commit is made though GitHub can\'t find a blob or the tree it just took at first, and not when it never does', async t => {
  const repo = repository(t);
  const parent = repo.git('rev-parse', 'HEAD');
  const tree = repo.git('rev-parse', `${repo.commit('child', { 'new.txt': 'new\n' })}^{tree}`);
  const blob = repo.git('hash-object', join(repo.dir, 'new.txt'));
  const noBlob = [422, `tree.sha ${blob} is not a valid blob`];
  const make = async refusals => {
    const posted = [], waits = [];
    const made = { 'git/blobs': { sha: blob }, 'git/trees': { sha: tree }, 'git/commits': { sha: 'c'.repeat(40), tree: { sha: tree }, parents: [{ sha: parent }] } };
    const fetchImpl = async url => {
      const path = url.replace('https://api.github.com/repos/o/r/', '');
      posted.push(path);
      const [status, message] = refusals[path]?.shift() ?? [];
      return status ? Response.json({ message }, { status }) : Response.json(made[path], { status: 201 });
    };
    const commit = await createCommitOnGitHub({ root: repo.dir, tree, parent, message: 'm', repository: 'o/r', token: 't', fetchImpl, wait: async ms => { waits.push(ms); } }).catch(error => error.message);
    return { commit, posted, waits };
  };
  assert.deepEqual(await make({ 'git/trees': [noBlob, [400, 'We received a malformed request from your client. Sorry about that. Please try resubmitting your request and contact us if the problem persists.']], 'git/commits': [[422, 'Tree SHA does not exist']] }),
    { commit: 'c'.repeat(40), posted: ['git/blobs', 'git/trees', 'git/trees', 'git/trees', 'git/commits', 'git/commits'], waits: [10_000, 10_000, 10_000] });
  assert.deepEqual(await make({ 'git/trees': [noBlob, noBlob, noBlob] }),
    { commit: `GitHub answered 422 for POST repos/o/r/git/trees: ${noBlob[1]}`, posted: ['git/blobs', 'git/trees', 'git/trees', 'git/trees'], waits: [10_000, 10_000] });
});

test('a tree GitHub refuses stops the commit with GitHub\'s reason, before any commit is made', async t => {
  const repo = repository(t);
  const parent = repo.git('rev-parse', 'HEAD');
  const tree = repo.git('rev-parse', `${repo.commit('child', { 'new.txt': 'new\n' })}^{tree}`);
  const posted = [];
  const fetchImpl = async (url, options) => {
    posted.push(url.replace('https://api.github.com/repos/o/r/', ''));
    if (url.endsWith('/git/blobs')) return Response.json({ sha: repo.git('hash-object', join(repo.dir, 'new.txt')) }, { status: 201 });
    if (url.endsWith('/git/trees')) return Response.json({ message: 'GitRPC::BadObjectState' }, { status: 422 });
    return Response.json({}, { status: 500 });
  };
  await assert.rejects(createCommitOnGitHub({ root: repo.dir, tree, parent, message: 'm', repository: 'o/r', token: 't', fetchImpl, wait: async () => {} }),
    /^Error: GitHub answered 422 for POST repos\/o\/r\/git\/trees: GitRPC::BadObjectState$/);
  assert.deepEqual(posted, ['git/blobs', 'git/trees'], 'no commit is posted after a refused tree');
});

// The golden test: cutting the commits beta.80 and beta.81 were released from gives, byte for byte, the trees of their release pull
// requests' merge commits (#4487 and #4517), the folds at the dates those releases have. It needs this repository's history: a
// shallow checkout skips it, but with AGENTRUN_RELEASE_GOLDEN_REQUIRED=1 (ci.yml's checks shard, which has the history) it fails.
const golden = [
  { release: '0.1.0-beta.80', proven: '96623927b577962e267013f7b67587240869abec', tree: 'f4e53e1eafff7157715e856969fcb0fd5317cb67', date: '2026-12-01' },
  { release: '0.1.0-beta.81', proven: '0d16b6fdbd8dd1e37972436a44ee0c2319ac6fde', tree: 'f7caa3908d413d6da6fd363e85614ed7161baa09', date: '2026-12-01' },
];
const has = sha => { try { execFileSync('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd: here, stdio: 'ignore' }); return true; } catch { return false; } };
const tagged = tag => { try { execFileSync('git', ['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`], { cwd: here, stdio: 'ignore' }); return true; } catch { return false; } };
for (const { release, proven, tree, date } of golden) {
  const missing = !has(proven) || !tagged('v0.1.0-beta.79') || !tagged('v0.1.0-beta.80');
  const required = process.env.AGENTRUN_RELEASE_GOLDEN_REQUIRED === '1';
  test(`a cut of ${proven.slice(0, 10)} is ${release}'s release commit, tree ${tree.slice(0, 10)}`, { skip: missing && !required && 'this checkout lacks the release history (a shallow clone)' }, async () => {
    assert.ok(!missing, `AGENTRUN_RELEASE_GOLDEN_REQUIRED is set and this checkout lacks ${proven} or the tags v0.1.0-beta.79 and v0.1.0-beta.80: fetch the full history and the tags`);
    const cut = await cutFiles({ root: here, sha: proven, date });
    assert.equal(cut.version, release);
    const made = await writeCut({ root: here, sha: proven, files: cut.files, message: cutMessage(cut.version, proven), when: `${date}T00:00:00Z` });
    assert.equal(made.tree, tree);
  });
}

// The release workflow's runs as GitHub lists them: newest first, `per_page` at a time, only runs filed under `status` when it is given
// (a run's `filedAs`, the status GitHub's filter matches, is its status unless the test says otherwise), and each run's jobs: its
// `jobs`, { name: status } (none listed when it has none; a job's status may be { status, conclusion, steps: { name: status } }, the
// job and its steps, a step's status may be { status, conclusion }), or a number, an HTTP error for that read. Each poll (until the wait waits)
// answers from the next state of all runs, the last one again once they run out; a number or a function answers every read of it.
const releaseRuns = states => {
  const asked = [];
  let poll = 0;
  const fetchImpl = async (url, init) => {
    asked.push({ url: String(url), auth: init?.headers?.authorization, poll });
    const state = states[Math.min(poll, states.length - 1)];
    if (typeof state === 'number') return new Response(null, { status: state });
    if (typeof state === 'function') return state(new URL(url));
    // A run's `deployed` ({ job name: the newest status of its npm-release deployment }, or a number, an HTTP error for every
    // deployment read) answers the deployments of its head_sha; each job's id is jobId(run, its index), its deployment's that + 1e6.
    const deploymentsOf = /\/repos\/[^/]+\/[^/]+\/deployments$/.exec(new URL(url).pathname);
    const statusesOf = /\/deployments\/(\d+)\/statuses$/.exec(new URL(url).pathname);
    if (deploymentsOf || statusesOf) {
      const owner = deploymentsOf ? state.find(each => each.head_sha && each.head_sha === new URL(url).searchParams.get('sha')) : state.find(each => Object.keys(each.jobs ?? {}).some((name, at) => jobId(each, at) + 1e6 === Number(statusesOf[1])));
      if (typeof owner?.deployed === 'number') return new Response(null, { status: owner.deployed });
      if (owner?.deployed === 'throw') throw new TypeError('fetch failed');
      const names = Object.keys(owner?.jobs ?? {});
      if (deploymentsOf) return Response.json(Object.keys(owner?.deployed ?? {}).map(name => ({ id: jobId(owner, names.indexOf(name)) + 1e6, environment: 'npm-release' })));
      const at = names.findIndex((name, index) => jobId(owner, index) + 1e6 === Number(statusesOf[1]));
      const named = owner.deployed[names[at]];
      const [stateNow, job] = Array.isArray(named) ? named : [named, jobId(owner, at)];
      return Response.json([{ state: stateNow, log_url: `https://github.com/o/r/actions/runs/${owner.id}/job/${job}` }]);
    }
    const jobsOf = /\/actions\/runs\/(\d+)\/jobs$/.exec(new URL(url).pathname);
    if (jobsOf) {
      const owner = state.find(each => each.id === Number(jobsOf[1]));
      const jobs = owner?.jobs ?? {};
      if (typeof jobs === 'number') return new Response(null, { status: jobs });
      return Response.json({ total_count: Object.keys(jobs).length, jobs: Object.entries(jobs).map(([name, status], at) => ({ id: jobId(owner, at), ...(typeof status === 'object'
        ? { name, status: status.status, ...(status.conclusion ? { conclusion: status.conclusion } : {}), steps: Object.entries(status.steps ?? {}).map(([step, stepStatus]) => ({ name: step, ...(typeof stepStatus === 'object' ? stepStatus : { status: stepStatus }) })) } : { name, status }) })) });
    }
    const query = new URL(url).searchParams;
    const runs = state.filter(run => !query.get('status') || (run.filedAs === undefined ? run.status : run.filedAs) === query.get('status')).slice(0, Number(query.get('per_page') ?? 30));
    return Response.json({ total_count: runs.length, workflow_runs: runs });
  };
  let clock = 0;
  const waits = [];
  const wait = async ms => { waits.push(ms); clock += ms; poll += 1; };
  return { asked, fetchImpl, wait, now: () => clock, waits };
};
const jobId = (run, at) => run.id * 100 + at;
const run = (id, tag, status, jobs) => ({ id, head_branch: tag, status, conclusion: status === 'completed' ? 'success' : null, ...(jobs ? { jobs } : {}) });
const done = count => Array.from({ length: count }, (_, at) => run(100 + count - at, `v0.1.0-beta.${100 + count - at}`, 'completed'));
// The upload jobs, each in `status`, with the jobs before them done; `overrides` sets single jobs.
const uploads = (status, overrides = {}) => ({ gate: 'completed', verify: 'completed', ...Object.fromEntries(UPLOAD_JOBS.map(name => [name, status])), ...overrides });
// A publish job in progress, its release packages' step and its launcher's step each in a status.
const publishing = (packages, launcher) => ({ status: 'in_progress', steps: { 'Set up job': 'completed', [PUBLISH_STEPS.packages]: packages, [PUBLISH_STEPS.launcher]: launcher } });
const jobsAsked = runs => runs.asked.map(each => each.url).filter(url => url.includes('/jobs'));

test('the cut goes on at once when no release run is unfinished, reading the newest runs and each unfinished status once', async () => {
  const runs = releaseRuns([done(3)]);
  assert.equal(await waitForRelease({ repository: 'o/r', token: 't', ...runs, log: () => {} }), 0);
  assert.deepEqual(UNFINISHED_RUN_STATUSES, ['requested', 'queued', 'pending', 'waiting', 'in_progress']);
  assert.deepEqual(UPLOAD_JOBS, ['publish', 'pypi', 'box']);
  assert.deepEqual(runs.asked.map(each => each.url).sort(), ['https://api.github.com/repos/o/r/actions/workflows/release.yml/runs?per_page=20', ...UNFINISHED_RUN_STATUSES.map(status => `https://api.github.com/repos/o/r/actions/workflows/release.yml/runs?status=${status}&per_page=100`)].sort());
  assert.ok(runs.asked.every(each => each.auth === 'Bearer t'));
  assert.deepEqual(runs.waits, []);
});

test('the cut waits while a release run has not started an upload job, and goes on once all three run, before the run ends', async () => {
  const cases = [
    ['no jobs yet', run(4, 'v0.1.0-beta.86', 'pending'), /publish not listed, pypi not listed, box not listed/],
    ['in its verify job', run(4, 'v0.1.0-beta.86', 'in_progress', { gate: 'completed', verify: 'in_progress' }), /publish not listed/],
    ...['queued', 'pending', 'requested'].flatMap(status => UPLOAD_JOBS.map(name =>
      [`${name} ${status}`, run(4, 'v0.1.0-beta.86', 'in_progress', uploads('in_progress', { [name]: status })), new RegExp(`${name} ${status}`)])),
  ];
  for (const [label, busy, named] of cases) {
    const runs = releaseRuns([[busy, ...done(2)], [busy, ...done(2)], [run(4, 'v0.1.0-beta.86', 'in_progress', uploads('in_progress', { box: 'completed' })), ...done(2)]]);
    const lines = [];
    assert.equal(await waitForRelease({ repository: 'o/r', ...runs, log: line => lines.push(line) }), 60_000, label);
    assert.deepEqual(runs.waits, [30_000, 30_000], label);
    assert.match(lines[0], /^Waiting for the release before this one: v0\.1\.0-beta\.86 \(run 4, /, label);
    assert.match(lines[0], named, label);
    assert.ok(jobsAsked(runs).every(url => url === 'https://api.github.com/repos/o/r/actions/runs/4/jobs?per_page=100'), `${label}: only the unfinished run's jobs`);
  }
});

test('upload jobs that ended, or were skipped (a failed verify job), count as started: the run after them holds nothing', async () => {
  const runs = releaseRuns([[run(4, 'v0.1.0-beta.86', 'in_progress', uploads('completed', { 'fresh-install': 'in_progress', website: 'queued' })), ...done(1)]]);
  assert.equal(await waitForRelease({ repository: 'o/r', ...runs, log: () => {} }), 0);
});

test('an older release run that is unfinished again (a re-run) holds the cut however many runs are newer', async () => {
  const rerun = [...done(40), run(7, 'v0.1.0-beta.60', 'in_progress', uploads('completed', { publish: 'queued' }))];
  const runs = releaseRuns([rerun, done(41)]);
  const lines = [];
  assert.equal(await waitForRelease({ repository: 'o/r', ...runs, log: line => lines.push(line) }), 30_000);
  assert.match(lines[0], /v0\.1\.0-beta\.60 \(run 7, publish queued, pypi completed, box completed\)/);
});

// beta.90's run was in progress between its jobs while GitHub's status filter listed it under no unfinished status; the cut tagged
// beta.91 behind it. The newest runs carry each run's own status.
test('a run the status filter files under no unfinished status, or under another, still holds the cut while it has not started uploading', async () => {
  for (const filedAs of [null, 'completed', 'queued']) {
    const busy = [{ ...run(90, 'v0.1.0-beta.90', 'in_progress', { gate: 'completed' }), filedAs }, ...done(2)];
    const runs = releaseRuns([busy, [run(90, 'v0.1.0-beta.90', 'completed'), ...done(2)]]);
    const lines = [];
    assert.equal(await waitForRelease({ repository: 'o/r', ...runs, log: line => lines.push(line) }), 30_000, String(filedAs));
    assert.equal(lines[0], 'Waiting for the release before this one: v0.1.0-beta.90 (run 90, publish not listed, pypi not listed, box not listed).', `named once (${filedAs})`);
  }
});

test('runs or jobs that cannot be read hold the wait: an HTTP error, no answer, a body with no list, a body that is not JSON', async () => {
  const answers = [
    502,
    () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }); },
    () => Response.json({ message: 'not a list' }),
    () => new Response('{"workflow_runs": [', { status: 200, headers: { 'content-type': 'application/json' } }),
  ];
  for (const answer of answers) {
    const runs = releaseRuns([answer, done(1)]);
    const lines = [];
    assert.equal(await waitForRelease({ repository: 'o/r', ...runs, log: line => lines.push(line) }), 30_000, String(answer));
    assert.match(lines[0], /the runs could not be read \(newest: /, String(answer));
  }
  const runs = releaseRuns([[run(4, 'v0.1.0-beta.86', 'in_progress', 502)], [run(4, 'v0.1.0-beta.86', 'in_progress', uploads('in_progress'))]]);
  const lines = [];
  assert.equal(await waitForRelease({ repository: 'o/r', ...runs, log: line => lines.push(line) }), 30_000);
  assert.equal(lines[0], 'Waiting for the release before this one: the runs could not be read (jobs of run 4: 502).');
  const listless = releaseRuns([url => (url.pathname.endsWith('/jobs') ? Response.json({ jobs: 'none' }) : Response.json({ workflow_runs: [run(4, 'v0.1.0-beta.86', 'in_progress')] })), [run(4, 'v0.1.0-beta.86', 'completed')]]);
  const said = [];
  assert.equal(await waitForRelease({ repository: 'o/r', ...listless, log: line => said.push(line) }), 30_000);
  assert.match(said[0], /jobs of run 4: no list of jobs/);
});

// beta.104's box, re-run after a ghcr.io outage, waited 50 minutes at the npm-release approval, and the cut behind it failed after 40.
test('upload jobs held at the npm-release approval do not hold the cut: they wait for a person, and the new release queues behind them', async () => {
  for (const held of [uploads('waiting'), uploads('completed', { box: 'waiting' }), uploads('in_progress', { pypi: 'waiting', box: 'waiting' })]) {
    const runs = releaseRuns([[run(5, 'v0.1.0-beta.104', 'waiting', held), ...done(2)]]);
    const lines = [];
    assert.equal(await waitForRelease({ repository: 'o/r', ...runs, log: line => lines.push(line) }), 0, JSON.stringify(held));
    assert.deepEqual([runs.waits, lines], [[], []]);
  }
  const queued = releaseRuns([[run(5, 'v0.1.0-beta.104', 'in_progress', uploads('waiting', { box: 'queued' }))], [run(5, 'v0.1.0-beta.104', 'in_progress', uploads('waiting'))]]);
  const lines = [];
  assert.equal(await waitForRelease({ repository: 'o/r', ...queued, log: line => lines.push(line) }), 30_000, 'a job not yet at the approval still holds it');
  assert.match(lines[0], /box queued/);
});

test('a release that has not started its uploads when the budget runs out does not fail the cut: it goes on with a warning naming it', async () => {
  const runs = releaseRuns([[run(5, 'v0.1.0-beta.86', 'in_progress', uploads('in_progress', { box: 'pending' }))]]);
  const lines = [];
  assert.equal(await waitForRelease({ repository: 'o/r', ...runs, log: line => lines.push(line) }), RELEASE_WAIT_MS);
  assert.equal(RELEASE_WAIT_MS, 40 * 60_000);
  assert.equal(runs.waits.length, RELEASE_WAIT_MS / 30_000, 'every 30 seconds until the budget');
  assert.equal(lines.at(-1), "::warning::A release has not started its uploads after 40 minutes: v0.1.0-beta.86 (run 5, publish in_progress, pypi in_progress, box pending; publish's packages not listed, launcher not listed). Cutting anyway: pypi's and box's concurrency groups queue every pending job, so the new release's jobs queue behind it.");
});

// The verify job's last step: the release's upload jobs start once every older release's pypi and box have ended and its publish job
// has uploaded the release packages, so pypi and box find their groups free and the three ask for one approval together.
test('the verify job waits until every older release has finished its uploads, reading the runs as the cut does', async () => {
  const older = status => run(92, 'v0.1.0-beta.92', 'in_progress', uploads('completed', { publish: status }));
  const runs = releaseRuns([[run(93, 'v0.1.0-beta.93', 'in_progress', uploads('not listed')), older('in_progress'), ...done(1)], [run(93, 'v0.1.0-beta.93', 'in_progress'), older('completed'), ...done(1)]]);
  const lines = [];
  assert.equal(await waitForUploads({ repository: 'o/r', token: 't', runId: '93', ...runs, log: line => lines.push(line) }), 30_000);
  assert.deepEqual(lines, ['Waiting for the release before this one: v0.1.0-beta.92 (run 92, publish in_progress, pypi completed, box completed; publish\'s packages not listed, launcher not listed).']);
  assert.deepEqual([...new Set(runs.asked.map(each => each.url).filter(url => !url.includes('/jobs')))].sort(), ['https://api.github.com/repos/o/r/actions/workflows/release.yml/runs?per_page=20', ...UNFINISHED_RUN_STATUSES.map(status => `https://api.github.com/repos/o/r/actions/workflows/release.yml/runs?status=${status}&per_page=100`)].sort());
  assert.deepEqual([...new Set(jobsAsked(runs))], ['https://api.github.com/repos/o/r/actions/runs/92/jobs?per_page=100'], 'neither its own run nor a newer one');
  assert.ok(runs.asked.every(each => each.auth === 'Bearer t'));
});

test('the verify job holds for any older upload job not ended, and never for its own run or a newer one', async () => {
  for (const status of ['not listed', 'queued', 'pending', 'in_progress']) {
    for (const name of UPLOAD_JOBS) {
      const runs = releaseRuns([[run(92, 'v0.1.0-beta.92', 'in_progress', uploads('completed', { [name]: status }))], [run(92, 'v0.1.0-beta.92', 'completed')]]);
      assert.equal(await waitForUploads({ repository: 'o/r', runId: 93, ...runs, log: () => {} }), 30_000, `${name} ${status}`);
    }
  }
  const newer = releaseRuns([[run(94, 'v0.1.0-beta.94', 'in_progress', uploads('queued')), run(93, 'v0.1.0-beta.93', 'in_progress', uploads('queued'))]]);
  assert.equal(await waitForUploads({ repository: 'o/r', runId: 93, ...newer, log: () => {} }), 0);
  assert.deepEqual(jobsAsked(newer), []);
});

// beta.101 waited 564 s for beta.100's publish job, most of it beta.100's launcher waiting for npm to list serve. The older publish job
// has uploaded what this release's could collide with once its release packages' step has ended; its launcher's wait is not held for.
test('releases overlap in publish: the verify job goes on once every older publish job has uploaded its release packages', async () => {
  const older = (packages, launcher, others = 'completed') => run(100, 'v0.1.0-beta.100', 'in_progress', uploads(others, { publish: publishing(packages, launcher) }));
  const runs = releaseRuns([[older('in_progress', 'pending')], [older('completed', 'in_progress')]]);
  const lines = [];
  assert.equal(await waitForUploads({ repository: 'o/r', runId: 101, ...runs, log: line => lines.push(line) }), 30_000, 'not while its packages upload; not for its launcher');
  assert.deepEqual(lines, ['Waiting for the release before this one: v0.1.0-beta.100 (run 100, publish in_progress, pypi completed, box completed; publish\'s packages in_progress, launcher pending).']);
  for (const status of ['not listed', 'queued', 'pending', 'in_progress']) {
    assert.equal(await waitForUploads({ repository: 'o/r', runId: 101, ...releaseRuns([[older('completed', status)]]), log: () => {} }), 0, `launcher ${status}`);
    for (const name of ['pypi', 'box']) {
      const held = releaseRuns([[run(100, 'v0.1.0-beta.100', 'in_progress', uploads('completed', { publish: publishing('completed', 'completed'), [name]: status }))], [run(100, 'v0.1.0-beta.100', 'completed')]]);
      assert.equal(await waitForUploads({ repository: 'o/r', runId: 101, ...held, log: () => {} }), 30_000, `${name} ${status} still holds`);
    }
  }
  assert.equal(await waitForUploads({ repository: 'o/r', runId: 101, ...releaseRuns([[older('not listed', 'completed')], [run(100, 'v0.1.0-beta.100', 'completed')]]), log: () => {} }), 30_000, 'a step the job does not list has not ended');
});

// The launcher's upload is the one that moves npm's latest for `npx @parcha/agentrun`, and npm lists an upload minutes after it took
// it, so an older release's launcher is waited for by its step in GitHub's runs, not by npm.
test('the launcher step waits until every older release has ended its launcher step, then uploads in order', async () => {
  const older = launcher => run(100, 'v0.1.0-beta.100', 'in_progress', uploads('completed', { publish: publishing('completed', launcher) }));
  const runs = releaseRuns([[run(101, 'v0.1.0-beta.101', 'in_progress', uploads('completed', { publish: publishing('completed', 'in_progress') })), older('in_progress'), ...done(1)], [older('in_progress')], [older('completed')]]);
  const lines = [];
  assert.equal(await waitForOlderLaunchers({ repository: 'o/r', token: 't', runId: '101', ...runs, log: line => lines.push(line) }), 60_000);
  assert.deepEqual(lines, Array(2).fill('Waiting for the release before this one: v0.1.0-beta.100 (run 100, publish in_progress, pypi completed, box completed; publish\'s packages completed, launcher in_progress).'));
  assert.deepEqual([...new Set(jobsAsked(runs))], ['https://api.github.com/repos/o/r/actions/runs/100/jobs?per_page=100'], 'neither its own run nor a newer one');
  assert.ok(runs.asked.every(each => each.auth === 'Bearer t'));
  for (const status of ['not listed', 'queued', 'waiting', 'pending', 'in_progress']) {
    for (const job of [publishing('completed', status), ...(status === 'waiting' ? [] : [status])]) {
      const held = releaseRuns([[run(100, 'v0.1.0-beta.100', 'in_progress', uploads('completed', { publish: job }))], [run(100, 'v0.1.0-beta.100', 'completed')]]);
      assert.equal(await waitForOlderLaunchers({ repository: 'o/r', runId: 101, ...held, log: () => {} }), 30_000, `launcher ${status}, ${typeof job === 'string' ? 'the job' : 'its step'}`);
    }
  }
  // An ended publish job has nothing left to upload, whatever its steps say (a failed check skips the launcher); pypi and box are not
  // waited for here, nor is a newer release.
  for (const ended of [uploads('in_progress', { publish: 'completed' }), uploads('in_progress', { publish: { status: 'completed', steps: { [PUBLISH_STEPS.packages]: 'completed', [PUBLISH_STEPS.launcher]: 'pending' } } })]) {
    const runs = releaseRuns([[run(100, 'v0.1.0-beta.100', 'in_progress', ended)]]);
    assert.equal(await waitForOlderLaunchers({ repository: 'o/r', runId: 101, ...runs, log: () => {} }), 0);
  }
  const newer = releaseRuns([[run(102, 'v0.1.0-beta.102', 'in_progress', uploads('completed', { publish: publishing('in_progress', 'pending') }))]]);
  assert.equal(await waitForOlderLaunchers({ repository: 'o/r', runId: 101, ...newer, log: () => {} }), 0);
  assert.deepEqual(jobsAsked(newer), []);
});

// beta.556's run sat at the npm-release approval from 12-10 05:55Z, never approved: the approval goes to the newest release. Its box and
// pypi held their concurrency groups, every later release's box and pypi queued behind them, and the cut, the verify job and the
// launcher step of every release from beta.557 to beta.589 each ran out their 40 minutes on it (beta.580: 2404 s and 2420 s).
const parkedAt556 = (jobs = uploads('waiting')) => run(556, 'v0.1.0-beta.556', 'waiting', jobs);
const queuedBehind = (id, others = 'completed') => run(id, `v0.1.0-beta.${id}`, 'in_progress', uploads(others, { pypi: 'pending', box: 'queued' }));
test('a release run parked at the npm-release approval, and the pypi and box jobs queued behind it, hold none of the three waits', async () => {
  const state = [parkedAt556(), queuedBehind(579), queuedBehind(580, 'completed'), ...done(1)];
  for (const [label, waitFor] of [['cut', options => waitForRelease(options)], ['verify', options => waitForUploads({ ...options, runId: 590 })], ['launcher', options => waitForOlderLaunchers({ ...options, runId: 590 })]]) {
    const runs = releaseRuns([state]);
    const lines = [];
    assert.equal(await waitFor({ repository: 'o/r', ...runs, log: line => lines.push(line) }), 0, label);
    assert.deepEqual([runs.waits, lines], [[], []], label);
  }
});

test('only a job at the approval parks its group: a pypi or box job queued with nobody at the approval still holds the cut and the verify job', async () => {
  for (const name of ['pypi', 'box']) {
    const other = name === 'pypi' ? 'box' : 'pypi';
    // The job at the approval is the other one: this one is queued for its own group, or a runner, and GitHub will start it.
    const state = [run(580, 'v0.1.0-beta.580', 'in_progress', uploads('completed', { [name]: 'queued', [other]: 'waiting' }))];
    for (const [label, waitFor] of [['cut', options => waitForRelease(options)], ['verify', options => waitForUploads({ ...options, runId: 590 })]]) {
      const runs = releaseRuns([state, [run(580, 'v0.1.0-beta.580', 'completed')]]);
      const lines = [];
      assert.equal(await waitFor({ repository: 'o/r', ...runs, log: line => lines.push(line) }), 30_000, `${label}: ${name}`);
      assert.match(lines[0], new RegExp(`${name} queued`), `${label}: ${name}`);
    }
  }
  // A publish job queued (not at the approval) holds both too: publish has no group, so nothing parks it.
  for (const [label, waitFor] of [['cut', options => waitForRelease(options)], ['verify', options => waitForUploads({ ...options, runId: 590 })]]) {
    const runs = releaseRuns([[parkedAt556(), run(580, 'v0.1.0-beta.580', 'in_progress', uploads('waiting', { publish: 'queued' }))], [parkedAt556()]]);
    assert.equal(await waitFor({ repository: 'o/r', ...runs, log: () => {} }), 30_000, `${label}: publish queued`);
  }
});

// beta.618's run on 12-11: npm-release approved its box and pypi, but its publish job read "queued" with no runner for 90 minutes, while
// its deployment had gone from waiting to queued and back to waiting at 22:18:43-44Z and was never approved again. beta.619's verify job
// (2406 s) and beta.620's cut (40 minutes) waited for it, as for a job about to start.
const SHA = '2a970da65c'.padEnd(40, '0');
const lost618 = (deployed = { publish: 'waiting' }) => ({ ...run(618, 'v0.1.0-beta.618', 'in_progress', uploads('completed', { publish: 'queued' })), head_sha: SHA, deployed });
test('a publish job the API calls queued whose npm-release deployment waits for a person holds none of the three waits', async () => {
  for (const [label, waitFor] of [['cut', options => waitForRelease(options)], ['verify', options => waitForUploads({ ...options, runId: 619 })], ['launcher', options => waitForOlderLaunchers({ ...options, runId: 619 })]]) {
    const runs = releaseRuns([[lost618(), ...done(1)]]);
    const lines = [];
    assert.equal(await waitFor({ repository: 'o/r', ...runs, log: line => lines.push(line) }), 0, label);
    assert.deepEqual([runs.waits, lines], [[], []], label);
    if (label !== 'launcher') assert.ok(runs.asked.some(each => each.url === `https://api.github.com/repos/o/r/deployments?environment=npm-release&sha=${SHA}&per_page=100`), label);
  }
  // pypi and box the same: queued, their deployments waiting.
  for (const name of ['pypi', 'box']) {
    const runs = releaseRuns([[{ ...run(618, 'v0.1.0-beta.618', 'in_progress', uploads('completed', { [name]: 'queued' })), head_sha: SHA, deployed: { [name]: 'waiting' } }]]);
    assert.equal(await waitForUploads({ repository: 'o/r', runId: 619, ...runs, log: () => {} }), 0, name);
  }
});

test('a queued upload job still holds the cut and the verify job when its deployment is approved, unread, or names another job', async () => {
  const cases = [
    ['approved, waiting for a runner', lost618({ publish: 'queued' })],
    ['in progress', lost618({ publish: 'in_progress' })],
    ['deployments unreadable', lost618(500)],
    ['deployments read throws', lost618('throw')],
    ['no deployment', lost618({})],
    ['a waiting deployment of another job', lost618({ publish: ['waiting', 1] })],
    ['no head sha', { ...lost618(), head_sha: undefined }],
  ];
  for (const [label, older] of cases) {
    for (const [wait, waitFor] of [['cut', options => waitForRelease(options)], ['verify', options => waitForUploads({ ...options, runId: 619 })]]) {
      const runs = releaseRuns([[older], [run(618, 'v0.1.0-beta.618', 'completed')]]);
      const lines = [];
      assert.equal(await waitFor({ repository: 'o/r', ...runs, log: line => lines.push(line) }), 30_000, `${wait}: ${label}`);
      assert.match(lines[0], /publish queued/, `${wait}: ${label}`);
      if (label === 'no head sha') assert.ok(!runs.asked.some(each => each.url.includes('/deployments')), 'no deployment read without the run\'s commit');
    }
  }
  // Only jobs not started are asked about: a run whose uploads all started reads no deployment.
  const started = releaseRuns([[{ ...run(618, 'v0.1.0-beta.618', 'in_progress', uploads('completed', { publish: publishing('in_progress', 'pending') })), head_sha: SHA, deployed: { publish: 'waiting' } }], [run(618, 'v0.1.0-beta.618', 'completed')]]);
  assert.equal(await waitForUploads({ repository: 'o/r', runId: 619, ...started, log: () => {} }), 30_000);
  assert.ok(!started.asked.some(each => each.url.includes('/deployments')), 'no deployment read for a started job');
});

test('the verify job still waits for an older publish job approved and uploading, beside a parked run', async () => {
  const runs = releaseRuns([[parkedAt556(), run(589, 'v0.1.0-beta.589', 'in_progress', uploads('completed', { publish: publishing('in_progress', 'pending'), pypi: 'pending', box: 'pending' }))], [parkedAt556(), run(589, 'v0.1.0-beta.589', 'in_progress', uploads('completed', { publish: publishing('completed', 'in_progress'), pypi: 'pending', box: 'pending' }))]]);
  const lines = [];
  assert.equal(await waitForUploads({ repository: 'o/r', runId: 590, ...runs, log: line => lines.push(line) }), 30_000);
  assert.deepEqual(lines, ['Waiting for the release before this one: v0.1.0-beta.589 (run 589, publish in_progress, pypi pending, box pending; publish\'s packages in_progress, launcher pending).']);
});

test('the launcher step does not wait for an older publish job at the approval, and still waits for one approved and uploading', async () => {
  const parked = releaseRuns([[run(588, 'v0.1.0-beta.588', 'waiting', uploads('waiting'))]]);
  assert.equal(await waitForOlderLaunchers({ repository: 'o/r', runId: 590, ...parked, log: () => {} }), 0);
  const approved = releaseRuns([[run(588, 'v0.1.0-beta.588', 'waiting', uploads('waiting')), run(589, 'v0.1.0-beta.589', 'in_progress', uploads('completed', { publish: publishing('completed', 'in_progress') }))], [run(588, 'v0.1.0-beta.588', 'waiting', uploads('waiting'))]]);
  const lines = [];
  assert.equal(await waitForOlderLaunchers({ repository: 'o/r', runId: 590, ...approved, log: line => lines.push(line) }), 30_000);
  assert.deepEqual(lines, ['Waiting for the release before this one: v0.1.0-beta.589 (run 589, publish in_progress, pypi completed, box completed; publish\'s packages completed, launcher in_progress).']);
});

test('the launcher step uploads with a warning once the budget runs out, and refuses a run id that is not one', async () => {
  const runs = releaseRuns([[run(100, 'v0.1.0-beta.100', 'in_progress', uploads('completed', { publish: publishing('completed', 'in_progress') }))]]);
  const lines = [];
  assert.equal(await waitForOlderLaunchers({ repository: 'o/r', runId: 101, ...runs, log: line => lines.push(line) }), RELEASE_WAIT_MS);
  assert.equal(runs.waits.length, RELEASE_WAIT_MS / 30_000);
  assert.match(lines.at(-1), /^::warning::an older release's launcher has not been uploaded after 40 minutes: v0\.1\.0-beta\.100 \(run 100, .*launcher in_progress\)\. Uploading this launcher now; the read-back after it says where latest stands\.$/);
  for (const runId of [undefined, '', '0', 'abc', '12x']) await assert.rejects(waitForOlderLaunchers({ repository: 'o/r', runId, ...releaseRuns([[]]), log: () => {} }), /not a run id/, String(runId));
});

// A launcher about to go out as latest, after the wait for older launchers: newer runs whose launcher went out already. A re-run of an
// older release's publish job can start after a newer launcher went out, which the wait never sees: it orders unfinished runs only.
const launched = (launcher, job = {}) => ({ status: 'completed', conclusion: 'success', ...job, steps: { 'Set up job': 'completed', [PUBLISH_STEPS.packages]: { status: 'completed', conclusion: 'success' }, [PUBLISH_STEPS.launcher]: launcher } });
test('newer runs whose launcher step succeeded are named, finished or not; older runs and launcher steps that did not succeed are not', async () => {
  const runs = releaseRuns([[
    run(104, 'v0.1.0-beta.104', 'in_progress', uploads('completed', { publish: { status: 'in_progress', steps: { [PUBLISH_STEPS.launcher]: 'in_progress' } } })),
    run(103, 'v0.1.0-beta.103', 'completed', uploads('completed', { publish: launched({ status: 'completed', conclusion: 'failure' }) })),
    run(102, 'v0.1.0-beta.102', 'in_progress', uploads('completed', { publish: launched({ status: 'completed', conclusion: 'success' }, { status: 'in_progress', conclusion: undefined }) })),
    run(101, 'v0.1.0-beta.101', 'in_progress', uploads('completed', { publish: launched({ status: 'completed', conclusion: 'skipped' }) })),
    run(100, 'v0.1.0-beta.100', 'in_progress', uploads('completed', { publish: launched({ status: 'completed', conclusion: 'success' }) })),
    run(99, 'v0.1.0-beta.99', 'completed', uploads('completed', { publish: launched({ status: 'completed', conclusion: 'success' }) })),
  ]]);
  assert.deepEqual(await newerLaunchers({ repository: 'o/r', token: 't', runId: '100', ...runs }), ['v0.1.0-beta.102 (run 102)']);
  assert.deepEqual(runs.asked.map(each => each.url), ['https://api.github.com/repos/o/r/actions/workflows/release.yml/runs?per_page=20', ...[104, 103, 102, 101].map(id => `https://api.github.com/repos/o/r/actions/runs/${id}/jobs?per_page=100`)]);
  assert.ok(runs.asked.every(each => each.auth === 'Bearer t'));
  assert.deepEqual(await newerLaunchers({ repository: 'o/r', runId: 104, ...runs }), [], 'no newer run');
});

test('a newer run whose publish job has no launcher step (an older workflow) counts once that job succeeded', async () => {
  const runs = releaseRuns([[
    run(102, 'v0.1.0-beta.102', 'completed', uploads('completed', { publish: { status: 'completed', conclusion: 'success', steps: { 'Publish exact verified archives, every package at once': { status: 'completed', conclusion: 'success' } } } })),
    run(101, 'v0.1.0-beta.101', 'completed', uploads('completed', { publish: { status: 'completed', conclusion: 'failure', steps: {} } })),
    run(100, 'v0.1.0-beta.100', 'in_progress', uploads('completed')),
  ]]);
  assert.deepEqual(await newerLaunchers({ repository: 'o/r', runId: 100, ...runs }), ['v0.1.0-beta.102 (run 102)']);
});

test('reads that fail are tried again, and after the last try it throws, so the launcher is not published', async () => {
  const later = releaseRuns([503, 503, [run(102, 'v0.1.0-beta.102', 'completed', uploads('completed', { publish: launched({ status: 'completed', conclusion: 'success' }) }))]]);
  assert.deepEqual(await newerLaunchers({ repository: 'o/r', runId: 100, ...later }), ['v0.1.0-beta.102 (run 102)']);
  assert.deepEqual(later.waits, [NEWER_READ_RETRY_MS, NEWER_READ_RETRY_MS]);
  assert.deepEqual([NEWER_READ_TRIES, NEWER_READ_RETRY_MS], [3, 10_000]);
  const jobsDown = releaseRuns([[run(102, 'v0.1.0-beta.102', 'completed', 502)]]);
  await assert.rejects(newerLaunchers({ repository: 'o/r', runId: 100, ...jobsDown }), /^Error: the newer release runs could not be read \(runs\/102\/jobs\?per_page=100: 502, after 3 tries\), so this launcher was not published/);
  assert.equal(jobsDown.waits.length, 2);
  await assert.rejects(newerLaunchers({ repository: 'o/r', runId: 100, ...releaseRuns([() => Response.json({ nope: 1 })]) }), /no list of runs, after 3 tries/);
  for (const runId of [undefined, '', '0', 'abc']) await assert.rejects(newerLaunchers({ repository: 'o/r', runId, ...releaseRuns([[]]) }), /not a run id/, String(runId));
});

test('the verify job finds an older release re-run however many runs are newer, and holds for its uploads', async () => {
  const rerun = [run(141, 'v0.1.0-beta.141', 'in_progress', uploads('queued')), ...done(40), run(60, 'v0.1.0-beta.60', 'in_progress', uploads('completed', { pypi: 'in_progress' }))];
  const runs = releaseRuns([rerun, [run(141, 'v0.1.0-beta.141', 'in_progress', uploads('queued')), ...done(40), run(60, 'v0.1.0-beta.60', 'completed')]]);
  const lines = [];
  assert.equal(await waitForUploads({ repository: 'o/r', runId: 141, ...runs, log: line => lines.push(line) }), 30_000);
  assert.deepEqual(lines, ['Waiting for the release before this one: v0.1.0-beta.60 (run 60, publish completed, pypi in_progress, box completed).']);
});

test('the verify job goes on with a warning once the budget runs out, and refuses a run id that is not one', async () => {
  const runs = releaseRuns([[run(92, 'v0.1.0-beta.92', 'in_progress', uploads('in_progress'))]]);
  const lines = [];
  assert.equal(await waitForUploads({ repository: 'o/r', runId: 93, ...runs, log: line => lines.push(line) }), RELEASE_WAIT_MS);
  assert.equal(runs.waits.length, RELEASE_WAIT_MS / 30_000);
  assert.match(lines.at(-1), /^::warning::the uploads before this release have not finished after 40 minutes: v0\.1\.0-beta\.92 \(run 92, publish in_progress, pypi in_progress, box in_progress; publish's packages not listed, launcher not listed\)\. Going on/);
  for (const runId of [undefined, '', '0', 'abc', '12x']) await assert.rejects(waitForUploads({ repository: 'o/r', runId, ...releaseRuns([[]]), log: () => {} }), /not a run id/, String(runId));
});

const anotherFix = { 'changes/b-fix.md': '---\npackages: repo\nkind: fix\n---\nAnother fix.\n', 'src/a.js': 'a, fixed twice\n' };

test('the commits since the last release: after a tag on main, after the commit a tag off main was cut from, or just the commit', async t => {
  const repo = repository(t);
  const bare = repo.commit('docs: nothing to release', { 'src/b.js': 'b\n' });
  const next = repo.commit('fix: one more (#3)', anotherFix);
  assert.deepEqual(await commitsSinceRelease({ root: repo.dir, sha: next }), [repo.sha, bare, next], 'after beta.13, on main');
  assert.equal((await cutHere({ root: repo.dir, sha: repo.sha, date: '2026-12-02', when: '2026-12-02T09:00:00Z' })).tag, 'v0.1.0-beta.14');
  assert.deepEqual(await commitsSinceRelease({ root: repo.dir, sha: next }), [bare, next], 'after the commit beta.14 was cut from');
  assert.deepEqual(await commitsSinceRelease({ root: repo.dir, sha: repo.sha }), [repo.sha], 'the commit the tag was cut from');
  repo.git('checkout', '-q', '-b', 'side', bare);
  const side = repo.commit('fix: on a side branch', { 'changes/c-fix.md': '---\npackages: repo\nkind: fix\n---\nSide.\n' });
  repo.git('checkout', '-q', 'main');
  repo.git('merge', '-q', '--no-ff', '-m', 'merge the side branch', side);
  const merged = repo.git('rev-parse', 'HEAD');
  assert.deepEqual(await commitsSinceRelease({ root: repo.dir, sha: merged }), [bare, next, merged], 'first parents only: main\'s commits');
  for (const tag of ['v0.1.0-beta.13', 'v0.1.0-beta.14']) repo.git('tag', '-d', tag);
  assert.deepEqual(await commitsSinceRelease({ root: repo.dir, sha: next }), [next], 'no release tag');
  await assert.rejects(commitsSinceRelease({ root: repo.dir, sha: 'f'.repeat(40) }), /is not a commit here/);
});

// beta.90, beta.93 and beta.97: the merge queue cut its commit with the commit before it still unreleased (its cut run waiting on a
// release), folding both, and release-cut.yml then released the two alone: another tree, so the verify job built its own (7-9 min).
test('the queue builds both cuts release-cut.yml can make: the commits before released with this one, or each alone first', async t => {
  const repo = repository(t);
  const next = repo.commit('fix: one more (#3)', anotherFix);
  const day = { date: '2026-12-02' };
  const alone = await cutAlone({ root: repo.dir, sha: next, ...day, when: '2026-12-02T09:00:00Z' });
  assert.deepEqual([alone.before, alone.tag, alone.parent], [['v0.1.0-beta.14'], 'v0.1.0-beta.15', next]);
  assert.deepEqual(alone.folded, ['changes/b-fix.md'], 'only its own fragment');
  for (const tag of ['v0.1.0-beta.14', 'v0.1.0-beta.15']) repo.git('tag', '-d', tag);
  const together = await cutHere({ root: repo.dir, sha: next, ...day, when: '2026-12-02T09:00:00Z' });
  assert.equal(together.tag, 'v0.1.0-beta.14');
  assert.deepEqual(together.folded, ['changes/a-fix.md', 'changes/b-fix.md', 'changes/dsl-feature.md']);
  assert.notEqual(together.tree, alone.tree, 'two trees, two artifacts');

  // release-cut.yml, the two pushes cut one after the other: alone's tree. One push of both, or the first cut run replaced: together's.
  repo.git('tag', '-d', 'v0.1.0-beta.14');
  assert.equal((await prepareCut({ root: repo.dir, sha: repo.sha, ...day, when: '2026-12-02T10:00:00Z', ...fake() })).tag, 'v0.1.0-beta.14');
  const second = await prepareCut({ root: repo.dir, sha: next, ...day, when: '2026-12-02T10:05:00Z', ...fake() });
  assert.deepEqual([second.tag, second.tree], [alone.tag, alone.tree]);
  for (const tag of ['v0.1.0-beta.14', 'v0.1.0-beta.15']) repo.git('tag', '-d', tag);
  const once = await prepareCut({ root: repo.dir, sha: next, ...day, when: '2026-12-02T10:05:00Z', ...fake() });
  assert.deepEqual([once.tag, once.tree], [together.tag, together.tree]);
});

test('the second cut is skipped when no commit before it since the last release has a fragment, and cuts each one that has, in order', async t => {
  const repo = repository(t);
  const day = { date: '2026-12-02', when: '2026-12-02T09:00:00Z' };
  assert.match((await cutAlone({ root: repo.dir, sha: repo.sha, ...day })).reason, /no commit before [0-9a-f]{40} since the last release has a fragment to release/);
  assert.equal((await cutHere({ root: repo.dir, sha: repo.sha, ...day })).tag, 'v0.1.0-beta.14');
  const bare = repo.commit('docs: nothing to release', { 'src/b.js': 'b\n' });
  const own = repo.commit('fix: one more (#3)', anotherFix);
  const skipped = await cutAlone({ root: repo.dir, sha: own, ...day });
  assert.equal(skipped.skip, true, 'beta.14 released the first; the one after it has nothing');
  assert.deepEqual(repo.git('tag', '--list').split('\n'), ['v0.1.0-beta.13', 'v0.1.0-beta.14'], 'nothing tagged');
  const third = repo.commit('feat: a third (#4)', { 'changes/c-feature.md': '---\npackages: repo\nkind: feature\n---\nA third.\n' });
  const last = repo.commit('fix: the last (#5)', { 'changes/d-fix.md': '---\npackages: repo\nkind: fix\n---\nThe last.\n' });
  const cut = await cutAlone({ root: repo.dir, sha: last, ...day });
  assert.deepEqual([cut.before, cut.tag, cut.folded], [['v0.1.0-beta.15', 'v0.1.0-beta.16'], 'v0.1.0-beta.17', ['changes/d-fix.md']]);
  assert.equal(repo.git('rev-parse', 'v0.1.0-beta.15^1'), own);
  assert.equal(repo.git('rev-parse', 'v0.1.0-beta.16^1'), third);
  assert.ok(bare);
});

// beta.173: the queue packed both cuts of #4725 on beta.171, and release-cut.yml tagged beta.172, the commit before it released alone,
// before release-smoke cut #4725 again, on beta.172. That gave the alone cut's tree, not the tree the smoke checks first, so the smoke
// stopped there and smoked neither cut, and the release built its own archives (+4:50) though the queue had packed its very tree.
test('the smoke cuts both again on the release the queue cut them on, though a release was tagged since', async t => {
  const repo = repository(t);
  const next = repo.commit('fix: one more (#3)', anotherFix);
  const day = { date: '2026-12-02', when: '2026-12-02T09:00:00Z' };
  // release-archives: the cut on beta.13, then the cut after the commit before it released alone.
  const together = await cutHere({ root: repo.dir, sha: next, ...day });
  repo.git('tag', '-d', together.tag);
  const alone = await cutAlone({ root: repo.dir, sha: next, ...day });
  assert.equal(together.previous, 'v0.1.0-beta.13', 'its previous= output');
  assert.notEqual(together.tree, alone.tree);
  for (const tag of [...alone.before, alone.tag]) repo.git('tag', '-d', tag);
  // Between the two jobs, release-cut.yml releases the commit before it alone.
  assert.equal((await prepareCut({ root: repo.dir, sha: repo.sha, ...day, ...fake() })).tag, 'v0.1.0-beta.14');
  // release-smoke on the newest tag: the alone cut's tree, where it checks the first cut's.
  const newest = await cutHere({ root: repo.dir, sha: next, ...day });
  assert.deepEqual([newest.previous, newest.tree], ['v0.1.0-beta.14', alone.tree]);
  repo.git('tag', '-d', newest.tag);
  // release-smoke on beta.13: each cut as packed.
  assert.deepEqual(await forgetReleasesAfter({ root: repo.dir, sha: next, previous: 'v0.1.0-beta.13' }), ['v0.1.0-beta.14']);
  const first = await cutHere({ root: repo.dir, sha: next, ...day });
  assert.deepEqual([first.tag, first.tree], [together.tag, together.tree]);
  repo.git('tag', '-d', first.tag);
  assert.deepEqual(await forgetReleasesAfter({ root: repo.dir, sha: next, previous: 'v0.1.0-beta.13' }), [], 'none made since: the second cut');
  const second = await cutAlone({ root: repo.dir, sha: next, ...day });
  assert.deepEqual([second.before, second.tag, second.tree], [alone.before, alone.tag, alone.tree]);
});

test('release-smoke\'s command cuts on --previous with the tags made since deleted here, prints that release, and takes an empty one as none', async t => {
  const repo = repository(t);
  const next = repo.commit('fix: one more (#3)', anotherFix);
  const day = { date: '2026-12-02', when: '2026-12-02T09:00:00Z' };
  // The script and what it imports, in the repository it cuts: its root is the directory above its own.
  mkdirSync(join(repo.dir, 'scripts'));
  for (const file of ['release-cut.mjs', 'changes.mjs', 'release-ci-gate.mjs', 'release-gated-cut.mjs', 'release-version.mjs', 'is-main.mjs']) copyFileSync(join(here, 'scripts', file), join(repo.dir, 'scripts', file));
  const cli = (...args) => spawnSync(process.execPath, [join(repo.dir, 'scripts/release-cut.mjs'), '--local', '--sha', next, '--date', day.date, ...args], { cwd: repo.dir, encoding: 'utf8', env: { ...process.env, GITHUB_REPOSITORY: '', GH_TOKEN: '', GITHUB_STEP_SUMMARY: '' } });
  const packed = await cutHere({ root: repo.dir, sha: next, ...day });
  repo.git('tag', '-d', packed.tag);
  assert.equal((await prepareCut({ root: repo.dir, sha: repo.sha, ...day, ...fake() })).tag, 'v0.1.0-beta.14');
  const smoke = cli('--previous', 'v0.1.0-beta.13');
  assert.equal(smoke.status, 0, smoke.stderr);
  assert.equal(smoke.stdout, `tag=${packed.tag}\ncommit=${repo.git('rev-parse', packed.tag)}\nparent=${next}\ntree=${packed.tree}\nprevious=v0.1.0-beta.13\n`);
  assert.match(smoke.stderr, /^Cut on v0\.1\.0-beta\.13, as before: deleted here the tags made since, v0\.1\.0-beta\.14\.\n/);
  assert.deepEqual(repo.git('tag', '--list').split('\n'), ['v0.1.0-beta.13', packed.tag], 'beta.14 gone here, and the cut tagged');
  // An empty one, from a cut on no release: no tag is deleted, and the cut is on the newest.
  repo.git('tag', '-d', packed.tag);
  assert.equal((await prepareCut({ root: repo.dir, sha: repo.sha, ...day, ...fake() })).tag, 'v0.1.0-beta.14');
  const none = cli('--previous', '');
  assert.equal(none.status, 0, none.stderr);
  assert.match(none.stdout, /^tag=v0\.1\.0-beta\.15\n[\s\S]*\nprevious=v0\.1\.0-beta\.14\n$/);
  assert.doesNotMatch(none.stderr, /Cut on/);
});

test('the smoke refuses a release to cut on that is not a tag here, or not the newest under the commit once the later ones are gone', async t => {
  const repo = repository(t);
  const next = repo.commit('fix: one more (#3)', anotherFix);
  const day = { date: '2026-12-02', when: '2026-12-02T09:00:00Z' };
  await assert.rejects(forgetReleasesAfter({ root: repo.dir, sha: next, previous: 'v0.1.0-beta.12' }), /"v0\.1\.0-beta\.12" is not a release tag here/);
  await assert.rejects(forgetReleasesAfter({ root: repo.dir, sha: next, previous: '' }), /"" is not a release tag here/);
  assert.equal((await prepareCut({ root: repo.dir, sha: next, ...day, ...fake() })).tag, 'v0.1.0-beta.14');
  await assert.rejects(forgetReleasesAfter({ root: repo.dir, sha: repo.sha, previous: 'v0.1.0-beta.14' }), /the newest release under [0-9a-f]{40} is v0\.1\.0-beta\.13, not v0\.1\.0-beta\.14/, 'beta.14 is cut from a later commit');
  assert.deepEqual(repo.git('tag', '--list').split('\n'), ['v0.1.0-beta.13', 'v0.1.0-beta.14'], 'nothing after it to delete');
  // release-cut.yml's own cut never deletes a tag.
  const refused = spawnSync(process.execPath, [join(here, 'scripts/release-cut.mjs'), '--sha', next, '--previous', 'v0.1.0-beta.13'], { encoding: 'utf8', env: { ...process.env, GITHUB_REPOSITORY: '', GH_TOKEN: '', GITHUB_STEP_SUMMARY: '' } });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /::error::--previous deletes tags in this checkout: it goes with --local only/);
});

// beta.177: the queue built #4737's commit with #4741 and the commit before it on main, unreleased: no cut of theirs had tagged yet.
// release-cut.yml then released those two together as beta.176 and #4737 alone as beta.177. That was neither the cut with every
// commit nor the cut after each was released alone, so the release built its own archives (6:40, where the queue's take about 1:50).
test('the queue also builds the cut that releases the commits before it together first, then it, the cut beta.177 got', async t => {
  const repo = repository(t);
  const third = repo.commit('feat: a third (#4)', { 'changes/c-feature.md': '---\npackages: repo\nkind: feature\n---\nA third.\n' });
  const next = repo.commit('fix: one more (#3)', anotherFix);
  const day = { date: '2026-12-02', when: '2026-12-02T09:00:00Z' };
  // release-cut.yml: one cut of the two before it, then its own.
  assert.equal((await prepareCut({ root: repo.dir, sha: third, ...day, ...fake() })).tag, 'v0.1.0-beta.14');
  const real = await prepareCut({ root: repo.dir, sha: next, ...day, ...fake() });
  assert.equal(real.tag, 'v0.1.0-beta.15');
  for (const tag of ['v0.1.0-beta.14', 'v0.1.0-beta.15']) repo.git('tag', '-d', tag);
  // The queue, on beta.13: the cut with every commit and the cut after each alone are other trees.
  const together = await cutHere({ root: repo.dir, sha: next, ...day });
  repo.git('tag', '-d', together.tag);
  const alone = await cutAlone({ root: repo.dir, sha: next, ...day });
  for (const tag of [...alone.before, alone.tag]) repo.git('tag', '-d', tag);
  assert.deepEqual([together.tag, alone.tag], ['v0.1.0-beta.14', 'v0.1.0-beta.16']);
  assert.ok(together.tree !== real.tree && alone.tree !== real.tree, 'neither is the release\'s tree');
  // The third cut is the release's, tag for tag.
  const after = await cutAfter({ root: repo.dir, sha: next, ...day });
  assert.deepEqual([after.before, after.tag, after.tree, after.parent, after.previous], [['v0.1.0-beta.14'], real.tag, real.tree, next, 'v0.1.0-beta.14']);
  assert.deepEqual(after.folded, ['changes/b-fix.md'], 'only its own fragment');
  assert.equal(repo.git('rev-parse', 'v0.1.0-beta.14^1'), third, 'the two before it, cut from the one before it');
});

test('the third cut is skipped when fewer than two commits before it carry a fragment: it would be the first cut or the second', async t => {
  const repo = repository(t);
  const day = { date: '2026-12-02', when: '2026-12-02T09:00:00Z' };
  const none = await cutAfter({ root: repo.dir, sha: repo.sha, ...day });
  assert.deepEqual(none, { skip: true, reason: `no commit before ${repo.sha} since the last release has a fragment to release: released together first, they are cutHere's cut` });
  // One commit with fragments (repo.sha's two), one with none, then this one: released together first, they are the alone cut.
  const bare = repo.commit('docs: nothing to release', { 'src/b.js': 'b\n' });
  const next = repo.commit('fix: one more (#3)', anotherFix);
  const one = await cutAfter({ root: repo.dir, sha: next, ...day });
  assert.deepEqual(one, { skip: true, reason: `one commit before ${next} since the last release has a fragment to release: released together first, they are cutAlone's cut` });
  assert.deepEqual(repo.git('tag', '--list').split('\n'), ['v0.1.0-beta.13'], 'nothing tagged');
  const alone = await cutAlone({ root: repo.dir, sha: next, ...day });
  for (const tag of [...alone.before, alone.tag]) repo.git('tag', '-d', tag);
  assert.equal((await cutHere({ root: repo.dir, sha: bare, ...day })).tag, 'v0.1.0-beta.14');
  assert.equal((await cutHere({ root: repo.dir, sha: next, ...day })).tree, alone.tree, 'the skipped cut is the alone cut\'s tree');
});

test('with one commit before it carrying a fragment, the third cut is still built when a commit after that one changes the Python client with no fragment: released together, the client moves once', async t => {
  const repo = repository(t);
  const day = { date: '2026-12-02', when: '2026-12-02T09:00:00Z' };
  // repo.sha: fragments and a client change; then a client change with no fragment; then this one.
  const client = repo.commit('fix: the client again, nothing to release', { 'python/agentrun/_client.py': 'START = 3\n' });
  const next = repo.commit('fix: one more (#3)', anotherFix);
  // release-cut.yml with the two before it pushed together, then this one: the client moves once, in beta.14.
  assert.equal((await prepareCut({ root: repo.dir, sha: client, ...day, ...fake() })).tag, 'v0.1.0-beta.14');
  const real = await prepareCut({ root: repo.dir, sha: next, ...day, ...fake() });
  assert.match(repo.git('show', `${real.commit}:python/pyproject.toml`), /version = "0\.3\.5"/);
  for (const tag of ['v0.1.0-beta.14', 'v0.1.0-beta.15']) repo.git('tag', '-d', tag);
  // The alone cut releases repo.sha alone: the client's change after it moves the client again in this one's cut.
  const alone = await cutAlone({ root: repo.dir, sha: next, ...day });
  for (const tag of [...alone.before, alone.tag]) repo.git('tag', '-d', tag);
  assert.match(repo.git('show', `${alone.commit}:python/pyproject.toml`), /version = "0\.3\.6"/);
  assert.notEqual(alone.tree, real.tree, 'one commit carries a fragment, and still the alone cut is not the release');
  const after = await cutAfter({ root: repo.dir, sha: next, ...day });
  assert.equal(after.skip, undefined, JSON.stringify(after));
  assert.deepEqual([after.before, after.tag, after.tree], [['v0.1.0-beta.14'], real.tag, real.tree], 'the third cut is the release');
  assert.deepEqual(repo.git('tag', '--list').split('\n'), ['v0.1.0-beta.13', 'v0.1.0-beta.14', 'v0.1.0-beta.15'], 'the alone cut\'s tags are gone, the third cut\'s kept');
});

test('with one commit before it carrying a fragment and none of its own, the third cut is skipped and leaves no tag', async t => {
  const repo = repository(t);
  const day = { date: '2026-12-02', when: '2026-12-02T09:00:00Z' };
  // repo.sha carries fragments; this one carries none, so nothing of it is released in any grouping.
  const next = repo.commit('docs: nothing to release', { 'src/c.js': 'c\n' });
  const after = await cutAfter({ root: repo.dir, sha: next, ...day });
  assert.equal(after.skip, true, JSON.stringify(after));
  assert.match(after.reason, new RegExp(`^${next} has no changes/ fragment that .* did not ship: nothing to release$`));
  assert.deepEqual(repo.git('tag', '--list').split('\n'), ['v0.1.0-beta.13'], 'the alone cut\'s tag for the commit before it is gone too');
});

test('the third cut is skipped when the commits before it release nothing together: a later one took the fragment out again, so it would be the first cut', async t => {
  const repo = repository(t);
  const day = { date: '2026-12-02', when: '2026-12-02T09:00:00Z' };
  // repo.sha carries fragments; the next commit reverts all of it; this one carries a fragment of its own.
  const reverted = repo.commit('revert: two changes', { 'changes/a-fix.md': null, 'changes/dsl-feature.md': null, 'src/a.js': 'a\n', 'python/agentrun/_client.py': 'START = 1\n' });
  const next = repo.commit('fix: one more (#3)', anotherFix);
  assert.equal((await cutHere({ root: repo.dir, sha: reverted, ...day })).skip, true, 'released together, the two before it release nothing');
  const first = await cutHere({ root: repo.dir, sha: next, ...day });
  repo.git('tag', '-d', first.tag);
  const after = await cutAfter({ root: repo.dir, sha: next, ...day });
  assert.deepEqual(after, { skip: true, reason: `the commits before ${next} since the last release have nothing to release together: its cut is cutHere's` });
  assert.deepEqual(repo.git('tag', '--list').split('\n'), ['v0.1.0-beta.13'], 'nothing tagged: the alone cut\'s tags are gone too');
  // Built, it would be the first cut's tree, kept under that tree's name over the first cut's archives.
  assert.equal((await cutHere({ root: repo.dir, sha: next, ...day })).tree, first.tree);
});

test('the command takes --after for the third cut, and one of --alone and --after only', async t => {
  const repo = repository(t);
  const third = repo.commit('feat: a third (#4)', { 'changes/c-feature.md': '---\npackages: repo\nkind: feature\n---\nA third.\n' });
  const next = repo.commit('fix: one more (#3)', anotherFix);
  const day = { date: '2026-12-02' };
  mkdirSync(join(repo.dir, 'scripts'));
  for (const file of ['release-cut.mjs', 'changes.mjs', 'release-ci-gate.mjs', 'release-gated-cut.mjs', 'release-version.mjs', 'is-main.mjs']) copyFileSync(join(here, 'scripts', file), join(repo.dir, 'scripts', file));
  const cli = (...args) => spawnSync(process.execPath, [join(repo.dir, 'scripts/release-cut.mjs'), '--local', '--sha', next, '--date', day.date, ...args], { cwd: repo.dir, encoding: 'utf8', env: { ...process.env, GITHUB_REPOSITORY: '', GH_TOKEN: '', GITHUB_STEP_SUMMARY: '' } });
  const both = cli('--alone', '--after');
  assert.equal(both.status, 1);
  assert.match(both.stderr, /::error::--alone and --after are two different cuts: give one/);
  assert.deepEqual(repo.git('tag', '--list').split('\n'), ['v0.1.0-beta.13'], 'nothing cut');
  const after = cli('--after');
  assert.equal(after.status, 0, after.stderr);
  const tree = repo.git('rev-parse', 'v0.1.0-beta.15^{tree}');
  assert.equal(after.stdout, `tag=v0.1.0-beta.15\ncommit=${repo.git('rev-parse', 'v0.1.0-beta.15')}\nparent=${next}\ntree=${tree}\nprevious=v0.1.0-beta.14\n`);
  assert.match(after.stderr, /, cut here first: v0\.1\.0-beta\.14\. Tagged here only\.\n$/);
  assert.equal(repo.git('rev-parse', 'v0.1.0-beta.14^1'), third);
});

// beta.228, 230, 234, 235 and 237: release-cut.yml was cutting the commit before (its run in progress, holding on an earlier release's
// uploads before it pushes the tag), and the queue, which reads the tags, cut on the release before that: none of its three cuts was
// the release's tree. The queue reads that run and tags its commit's release here first (runningCut, cutRunning).
const cutRuns = (runs, { status = 200, body } = {}) => {
  const asked = [];
  const fetchImpl = async (url, init) => {
    asked.push({ url, init });
    if (status instanceof Error) throw status;
    return { ok: status >= 200 && status < 300, status, json: async () => (body === undefined ? { total_count: runs.length, workflow_runs: runs } : typeof body === 'function' ? body() : body) };
  };
  return { asked, fetchImpl };
};
const cutRun = (id, sha, more = {}) => ({ id, head_sha: sha, head_branch: 'main', event: 'push', status: 'in_progress', path: '.github/workflows/release-cut.yml', run_started_at: '2026-12-04T23:52:10Z', ...more });

test('the commit release-cut.yml is cutting is the head of its one run in progress on main, read once', async () => {
  const one = cutRuns([cutRun(7, A)]);
  assert.deepEqual(await runningCut({ repository: 'o/r', token: 't', fetchImpl: one.fetchImpl }), { sha: A, run: 7, date: '2026-12-04' }, 'the day it started: its cut dates the release then');
  assert.equal(one.asked.length, 1);
  assert.equal(one.asked[0].url, 'https://api.github.com/repos/o/r/actions/workflows/release-cut.yml/runs?branch=main&event=push&status=in_progress&per_page=10');
  assert.equal(one.asked[0].init.headers.authorization, 'Bearer t');
  assert.ok(one.asked[0].init.signal, 'a read that hangs ends');
  assert.deepEqual(await runningCut({ repository: 'o/r', fetchImpl: cutRuns([]).fetchImpl }), { reason: 'no release-cut.yml runs are in progress on main' });
  // Cut runs go one at a time: two is a state it cannot tell from, so no guess.
  assert.deepEqual(await runningCut({ repository: 'o/r', fetchImpl: cutRuns([cutRun(7, A), cutRun(8, 'b'.repeat(40))]).fetchImpl }), { reason: '2 release-cut.yml runs are in progress on main' });
});

test('a run that is not release-cut.yml\'s push run in progress on main is not the one, and a read that fails gives no commit', async () => {
  const others = [cutRun(1, A, { status: 'queued' }), cutRun(2, A, { event: 'workflow_dispatch' }), cutRun(3, A, { head_branch: 'side' }), cutRun(4, A, { path: '.github/workflows/release.yml' }), cutRun(5, 'main'), cutRun(6, A.toUpperCase()), null];
  assert.deepEqual(await runningCut({ repository: 'o/r', fetchImpl: cutRuns(others).fetchImpl }), { reason: 'no release-cut.yml runs are in progress on main' });
  assert.deepEqual(await runningCut({ repository: 'o/r', fetchImpl: cutRuns([...others, cutRun(9, A)]).fetchImpl }), { sha: A, run: 9, date: '2026-12-04' });
  for (const started of [undefined, null, 'soon']) assert.deepEqual(await runningCut({ repository: 'o/r', fetchImpl: cutRuns([cutRun(9, A, { run_started_at: started })]).fetchImpl }), { sha: A, run: 9 }, 'no day: the cut\'s own');
  assert.deepEqual(await runningCut({ repository: 'o/r', fetchImpl: cutRuns([], { status: 403 }).fetchImpl }), { reason: 'release-cut.yml\'s runs could not be read: 403' });
  assert.deepEqual(await runningCut({ repository: 'o/r', fetchImpl: cutRuns([], { status: Object.assign(new Error('x'), { name: 'TimeoutError' }) }).fetchImpl }), { reason: 'release-cut.yml\'s runs could not be read: TimeoutError' });
  assert.deepEqual(await runningCut({ repository: 'o/r', fetchImpl: cutRuns([], { body: () => { throw new SyntaxError('not JSON'); } }).fetchImpl }), { reason: 'release-cut.yml\'s runs could not be read: SyntaxError' });
  for (const body of [{}, { workflow_runs: 'none' }, null]) assert.deepEqual(await runningCut({ repository: 'o/r', fetchImpl: cutRuns([], { body }).fetchImpl }), { reason: 'no release-cut.yml runs are in progress on main' });
});

// beta.230: beta.229 (through the running commit) was tagged on GitHub only after the queue cut, and beta.230 released the commits after it.
test('with the commit release-cut.yml is cutting tagged here first, the queue\'s first cut is the release\'s, the cuts it would make otherwise are not', async t => {
  const repo = repository(t);
  const running = repo.sha;
  const third = repo.commit('feat: a third (#4)', { 'changes/c-feature.md': '---\npackages: repo\nkind: feature\n---\nA third.\n' });
  const next = repo.commit('fix: one more (#3)', anotherFix);
  const day = { date: '2026-12-02', when: '2026-12-02T09:00:00Z' };
  // release-cut.yml: the running commit's release, then the commits after it together.
  assert.equal((await prepareCut({ root: repo.dir, sha: running, ...day, when: '2026-12-02T08:00:00Z', ...fake() })).tag, 'v0.1.0-beta.14');
  const real = await prepareCut({ root: repo.dir, sha: next, ...day, ...fake() });
  assert.equal(real.tag, 'v0.1.0-beta.15');
  for (const tag of ['v0.1.0-beta.14', 'v0.1.0-beta.15']) repo.git('tag', '-d', tag);
  // The queue on beta.13 alone: none of its three cuts is the release's tree.
  const trees = [];
  for (const cut of [cutHere, cutAlone, cutAfter]) {
    const made = await cut({ root: repo.dir, sha: next, ...day });
    trees.push(made.tree);
    for (const tag of [...(made.before ?? []), made.tag]) repo.git('tag', '-d', tag);
  }
  assert.ok(!trees.includes(real.tree), 'beta.230 built its archives');
  // With the running commit's release tagged here first.
  const first = await cutRunning({ root: repo.dir, sha: next, running, ...day });
  assert.deepEqual([first.tag, first.parent, first.previous], ['v0.1.0-beta.14', running, 'v0.1.0-beta.13']);
  const here = await cutHere({ root: repo.dir, sha: next, ...day });
  assert.deepEqual([here.tag, here.tree, here.previous], [real.tag, real.tree, 'v0.1.0-beta.14']);
  // The later cuts are on it too: alone, the third commit is cut first on beta.14.
  repo.git('tag', '-d', here.tag);
  const alone = await cutAlone({ root: repo.dir, sha: next, ...day });
  assert.deepEqual(alone.before, ['v0.1.0-beta.15']);
  assert.equal(repo.git('rev-parse', 'v0.1.0-beta.15^1'), third);
  assert.equal(alone.previous, 'v0.1.0-beta.15');
});

test('a commit that is not before the cut since the last release is not cut first, and one that releases nothing tags nothing', async t => {
  const repo = repository(t);
  const bare = repo.commit('docs: nothing to release', { 'src/b.js': 'b\n' });
  const next = repo.commit('fix: one more (#3)', anotherFix);
  const day = { date: '2026-12-02', when: '2026-12-02T09:00:00Z' };
  const tags = () => repo.git('tag', '--list').split('\n');
  assert.deepEqual(await cutRunning({ root: repo.dir, sha: next, running: 'f'.repeat(40), ...day }), { ignored: `${'f'.repeat(40)} is not a commit here` });
  assert.deepEqual(await cutRunning({ root: repo.dir, sha: next, running: next, ...day }), { ignored: `${next} is not a commit before ${next} since the last release` }, 'its own commit: a later push of main');
  repo.git('checkout', '-q', '-b', 'side', repo.sha);
  const side = repo.commit('fix: on a side branch', { 'changes/c-fix.md': '---\npackages: repo\nkind: fix\n---\nSide.\n' });
  repo.git('checkout', '-q', 'main');
  assert.deepEqual(await cutRunning({ root: repo.dir, sha: next, running: side, ...day }), { ignored: `${side} is not a commit before ${next} since the last release` }, 'not under it');
  assert.deepEqual(tags(), ['v0.1.0-beta.13']);
  // Tagged on GitHub by now (the run in progress after its tag): the commits since are after it.
  assert.equal((await prepareCut({ root: repo.dir, sha: repo.sha, ...day, ...fake() })).tag, 'v0.1.0-beta.14');
  assert.deepEqual(await cutRunning({ root: repo.dir, sha: next, running: repo.sha.slice(0, 12), ...day }), { ignored: `${repo.sha} is not a commit before ${next} since the last release` });
  // A commit with no fragment since: release-cut.yml tags nothing for it either.
  const skipped = await cutRunning({ root: repo.dir, sha: next, running: bare, ...day });
  assert.equal(skipped.skip, true);
  assert.match(skipped.reason, /has no changes\/ fragment that v0\.1\.0-beta\.14 did not ship: nothing to release$/);
  assert.deepEqual(tags(), ['v0.1.0-beta.13', 'v0.1.0-beta.14']);
});

// A cut run that started before midnight UTC dates its release that day, though it waits past midnight to tag it.
test('the running commit\'s release is dated the day its cut run started, not the queue\'s', async t => {
  const repo = repository(t);
  const running = repo.sha;
  const next = repo.commit('fix: one more (#3)', anotherFix);
  // release-cut.yml: the running commit cut on the 4th, then the next commit on the 5th.
  assert.equal((await prepareCut({ root: repo.dir, sha: running, date: '2026-12-04', when: '2026-12-04T23:52:10Z', ...fake() })).tag, 'v0.1.0-beta.14');
  const real = await prepareCut({ root: repo.dir, sha: next, date: '2026-12-05', when: '2026-12-05T00:09:00Z', ...fake() });
  for (const tag of ['v0.1.0-beta.14', 'v0.1.0-beta.15']) repo.git('tag', '-d', tag);
  // The queue on the 5th: dated the 5th, the running release is another tree, and so is every cut on it.
  const day = { date: '2026-12-05', when: '2026-12-05T00:02:00Z' };
  await cutRunning({ root: repo.dir, sha: next, running, ...day });
  assert.notEqual((await cutHere({ root: repo.dir, sha: next, ...day })).tree, real.tree);
  for (const tag of ['v0.1.0-beta.14', 'v0.1.0-beta.15']) repo.git('tag', '-d', tag);
  // Dated the 4th, as that run cut it.
  await cutRunning({ root: repo.dir, sha: next, running, ...day, date: '2026-12-04' });
  assert.equal((await cutHere({ root: repo.dir, sha: next, ...day })).tree, real.tree);
});

test('the command tags the running commit\'s release before --previous: the smoke cuts as packed whether GitHub has that tag by now or not', async t => {
  const repo = repository(t);
  const running = repo.sha;
  repo.commit('feat: a third (#4)', { 'changes/c-feature.md': '---\npackages: repo\nkind: feature\n---\nA third.\n' });
  const next = repo.commit('fix: one more (#3)', anotherFix);
  const day = { date: '2026-12-02' };
  mkdirSync(join(repo.dir, 'scripts'));
  for (const file of ['release-cut.mjs', 'changes.mjs', 'release-ci-gate.mjs', 'release-gated-cut.mjs', 'release-version.mjs', 'is-main.mjs']) copyFileSync(join(here, 'scripts', file), join(repo.dir, 'scripts', file));
  const cli = (...args) => spawnSync(process.execPath, [join(repo.dir, 'scripts/release-cut.mjs'), '--sha', next, '--date', day.date, ...args], { cwd: repo.dir, encoding: 'utf8', env: { ...process.env, GITHUB_REPOSITORY: '', GH_TOKEN: '', GITHUB_STEP_SUMMARY: '' } });
  const tags = () => repo.git('tag', '--list').split('\n');
  const outputs = said => Object.fromEntries(said.stdout.trim().split('\n').map(line => line.split('=')));
  // release-archives: the first cut, on the running commit's release.
  const packed = cli('--local', '--running', running);
  assert.equal(packed.status, 0, packed.stderr);
  const cut = outputs(packed);
  assert.deepEqual([cut.tag, cut.parent, cut.previous], ['v0.1.0-beta.15', next, 'v0.1.0-beta.14']);
  assert.match(packed.stderr, new RegExp(`^Cut first, as release-cut\\.yml is cutting it: v0\\.1\\.0-beta\\.14 on ${running}, tagged here only\\.\\n`));
  // release-smoke, before GitHub has beta.14: tagged here again, then cut on it.
  for (const tag of ['v0.1.0-beta.14', 'v0.1.0-beta.15']) repo.git('tag', '-d', tag);
  const early = cli('--local', '--running', running, '--previous', cut.previous);
  assert.equal(early.status, 0, early.stderr);
  assert.deepEqual([outputs(early).tag, outputs(early).tree], [cut.tag, cut.tree]);
  assert.match(early.stderr, /^Cut first, as release-cut\.yml is cutting it: v0\.1\.0-beta\.14 on [0-9a-f]{40}, tagged here only\.\nCut on v0\.1\.0-beta\.14, as before\.\n/);
  // release-smoke once GitHub has beta.14, and a beta.15 of the commit after it: not cut first; the tags after beta.14 deleted here.
  for (const tag of ['v0.1.0-beta.14', 'v0.1.0-beta.15']) repo.git('tag', '-d', tag);
  assert.equal((await prepareCut({ root: repo.dir, sha: running, ...day, when: '2026-12-02T08:00:00Z', ...fake() })).tag, 'v0.1.0-beta.14');
  assert.equal((await prepareCut({ root: repo.dir, sha: repo.git('rev-parse', `${next}^`), ...day, when: '2026-12-02T08:10:00Z', ...fake() })).tag, 'v0.1.0-beta.15');
  const late = cli('--local', '--running', running, '--previous', cut.previous);
  assert.equal(late.status, 0, late.stderr);
  assert.deepEqual([outputs(late).tag, outputs(late).tree], [cut.tag, cut.tree]);
  assert.match(late.stderr, new RegExp(`^Not cut first: ${running} is not a commit before ${next} since the last release\\.\\nCut on v0\\.1\\.0-beta\\.14, as before: deleted here the tags made since, v0\\.1\\.0-beta\\.15\\.\\n`));
  assert.deepEqual(tags(), ['v0.1.0-beta.13', 'v0.1.0-beta.14', 'v0.1.0-beta.15'], 'the cut\'s beta.15 is the only one now');
  // --running-date dates the running release: another day, another tree for the cut on it; empty, the cut's own day.
  repo.git('tag', '-d', 'v0.1.0-beta.15');
  for (const tag of ['v0.1.0-beta.14']) repo.git('tag', '-d', tag);
  const dated = cli('--local', '--running', running, '--running-date', '2026-12-01');
  assert.equal(dated.status, 0, dated.stderr);
  assert.notEqual(outputs(dated).tree, cut.tree);
  assert.match(repo.git('show', 'v0.1.0-beta.14:CHANGELOG.md'), /## 0\.1\.0-beta\.14 \(2026-12-01\)/);
  for (const tag of ['v0.1.0-beta.14', 'v0.1.0-beta.15']) repo.git('tag', '-d', tag);
  const undated = cli('--local', '--running', running, '--running-date', '');
  assert.equal(outputs(undated).tree, cut.tree);
  for (const tag of ['v0.1.0-beta.14', 'v0.1.0-beta.15']) repo.git('tag', '-d', tag);
  assert.equal((await prepareCut({ root: repo.dir, sha: running, ...day, when: '2026-12-02T08:00:00Z', ...fake() })).tag, 'v0.1.0-beta.14');
  // None in progress: an empty one cuts nothing first.
  const none = cli('--local', '--running', '');
  assert.equal(none.status, 0, none.stderr);
  assert.doesNotMatch(none.stderr, /cut first/i);
  // release-cut.yml's own cut never tags another commit.
  const refused = cli('--running', running);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /::error::--running tags in this checkout: it goes with --local only/);
});

// A re-run's verify step reads the tag its launcher went out under from the earlier attempts' publish logs (release.yml): attempt
// n's publish job is n * 10, and its log is the text `attempts[n]` gives (a status for no log), served at the URL GitHub redirects to.
// `fail` names URLs answered 502 that many times first.
const attemptLogs = (attempts, { fail = {} } = {}) => {
  const asked = [];
  const fetchImpl = async (url, options = {}) => {
    asked.push({ url, authorization: options.headers?.authorization, redirect: options.redirect });
    if (fail[url] > 0) { fail[url]--; return new Response(null, { status: 502 }); }
    let match = url.match(/\/runs\/100\/attempts\/(\d+)\/jobs\?per_page=100$/);
    if (match) return Response.json({ jobs: [{ id: 1, name: 'verify' }, ...(attempts[match[1]] === undefined ? [] : [{ id: Number(match[1]) * 10, name: 'publish' }])] });
    match = url.match(/\/actions\/jobs\/(\d+)\/logs$/);
    if (match) {
      if (typeof attempts[Number(match[1]) / 10] === 'number') return new Response(null, { status: attempts[Number(match[1]) / 10] });
      const location = `https://logs.test/${match[1]}`;
      // Unless told not to, fetch follows the redirect itself, headers and all, and hands back the log host's answer.
      return options.redirect === 'manual' ? new Response(null, { status: 302, headers: { location } }) : fetchImpl(location, options);
    }
    match = url.match(/^https:\/\/logs\.test\/(\d+)$/);
    if (match) return new Response(attempts[Number(match[1]) / 10]);
    return new Response(null, { status: 404 });
  };
  return { fetchImpl, asked, wait: async () => {} };
};
const record = (directory, tag) => `2026-12-02T20:00:00.0000000Z The launcher ${directory} went out under ${tag}.\n`;
const earlier = (attempt, logs, more = {}) => earlierLauncherTag({ repository: 'o/r', runId: 100, attempt, directory: 'launcher', ...logs, ...more });

test('a re-run reads the tag its launcher went out under from the newest earlier attempt whose publish log records it', async () => {
  const logs = attemptLogs({ 1: record('launcher', 'latest'), 2: 'npm refused\n' + record('launcher', 'next') + record('launcher', 'superseded'), 3: 'nothing here\n' });
  assert.equal(await earlier(4, logs, { token: 't' }), 'superseded');
  assert.ok(!logs.asked.some(each => each.url.includes('/attempts/1/')), 'an older attempt is not read once a newer one recorded the tag');
  const read = logs.asked.filter(each => each.url.startsWith('https://logs.test/'));
  assert.deepEqual(read.map(each => [each.url, each.authorization, each.redirect]), [['https://logs.test/30', undefined, 'error'], ['https://logs.test/20', undefined, 'error']], 'each log is read where GitHub redirects, without the token');
  assert.ok(logs.asked.filter(each => each.url.startsWith('https://api.github.com/')).every(each => each.authorization === 'Bearer t'));
  assert.equal(await earlier(2, attemptLogs({ 1: 'echo "The launcher $1 went out under $tag."\n' })), undefined, 'the step\'s own script, as the log prints it, is no record');
  assert.equal(await earlier(2, attemptLogs({ 1: record('serve', 'next') })), undefined, 'another package\'s record');
});

test('a first attempt reads nothing; an attempt with no publish job or no log is passed over; a log read that keeps failing throws', async () => {
  const first = attemptLogs({ 1: record('launcher', 'next') });
  assert.equal(await earlier(1, first), undefined);
  assert.deepEqual(first.asked, []);
  assert.equal(await earlier(4, attemptLogs({ 1: record('launcher', 'next'), 2: 410 })), 'next', 'attempt 3 has no publish job, attempt 2 no log');
  assert.equal(await earlier(2, attemptLogs({ 1: 404 })), undefined);
  assert.equal(await earlier(2, attemptLogs({ 1: record('launcher', 'next') }, { fail: { 'https://logs.test/10': NEWER_READ_TRIES - 1 } })), 'next');
  await assert.rejects(earlier(2, attemptLogs({ 1: record('launcher', 'next') }, { fail: { 'https://api.github.com/repos/o/r/actions/jobs/10/logs': NEWER_READ_TRIES } })), /^Error: attempt 1's publish log could not be read \(502, after 3 tries\)$/);
  await assert.rejects(earlier(2, attemptLogs({ 1: record('launcher', 'next') }, { fail: { 'https://api.github.com/repos/o/r/actions/runs/100/attempts/1/jobs?per_page=100': NEWER_READ_TRIES } })), /^Error: attempt 1's jobs could not be read \(502, after 3 tries\)$/);
  for (const [bad, why] of [[{ runId: 'x' }, /not a run id/], [{ attempt: 0 }, /not an attempt number/], [{ attempt: undefined }, /not an attempt number/], [{ directory: '../x' }, /not a package directory/]]) await assert.rejects(earlier(2, attemptLogs({}), bad), why);
});

// The launcher step's answer (release-cut.mjs --wait-for-older-launchers --tag <tag>): its first line is the tag the step uploads under.
test('the launcher\'s tag is the one given, or superseded with the reason when it was latest and a newer release\'s launcher went out', async () => {
  const newer = () => releaseRuns([[run(102, 'v0.1.0-beta.102', 'completed', uploads('completed', { publish: launched({ status: 'completed', conclusion: 'success' }) })), run(99, 'v0.1.0-beta.99', 'completed')]]);
  const lines = [];
  assert.equal(await launcherTag({ tag: 'latest', repository: 'o/r', runId: '100', ...newer(), log: line => lines.push(line) }),
    'superseded\nA newer release uploaded its launcher before this one: v0.1.0-beta.102 (run 102). This launcher goes out under the superseded tag, so latest never moves back to it.');
  assert.deepEqual(lines, ['No release before this one has a launcher to upload.']);
  for (const tag of ['next', 'superseded']) {
    const runs = newer();
    assert.equal(await launcherTag({ tag, repository: 'o/r', runId: '100', ...runs, log: () => {} }), tag);
    assert.ok(!runs.asked.some(each => each.url.includes('/runs/102/jobs')), `${tag}: no newer run is asked about`);
  }
  assert.equal(await launcherTag({ tag: 'latest', repository: 'o/r', runId: '102', ...newer(), log: () => {} }), 'latest', 'no newer launcher');
  for (const tag of [undefined, 'beta', '']) await assert.rejects(launcherTag({ tag, repository: 'o/r', runId: '100', ...newer() }), /usage: node scripts\/release-cut\.mjs --wait-for-older-launchers --tag <latest\|next\|superseded>/);
});
