// check-workflows.mjs: a GitHub workflow with a key twice in one map (two `env:` under a job, say) is refused, by file,
// line and column. YAML loaders differ on a duplicate (GitHub's takes one of them), so the second is never silently lost.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { holdsIdToken, unpinned, unpinnedActionProblems, workflowProblems } from './check-workflows.mjs';

const SCRIPT = fileURLToPath(new URL('./check-workflows.mjs', import.meta.url));
const ROOT = mkdtempSync(join(tmpdir(), 'check-workflows-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));

const TWO_ENVS = `name: ci
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    env:
      A: '1'
    steps:
      - run: echo "$A"
    env:
      B: '2'
`;

test('two env: keys under one job are refused, by file, line and column', () => {
  assert.deepEqual(workflowProblems(TWO_ENVS, 'ci.yml'), ['ci.yml:10:5: the key env appears twice in one map']);
});

test('a duplicate at any depth, in a step or at the top, is refused the same way', () => {
  const inStep = 'jobs:\n  t:\n    steps:\n      - run: a\n        run: b\n';
  assert.deepEqual(workflowProblems(inStep, 'x.yml'), ['x.yml:5:9: the key run appears twice in one map']);
  const atTop = 'on: push\nname: a\nname: b\n';
  assert.deepEqual(workflowProblems(atTop, 'y.yml'), ['y.yml:3:1: the key name appears twice in one map']);
});

test('YAML that does not parse is refused, by file and place', () => {
  const [problem, ...rest] = workflowProblems('jobs:\n  t: [unclosed\n', 'z.yml');
  assert.match(problem, /^z\.yml:\d+:\d+: /);
  assert.deepEqual(rest, []);
});

test('the same key in two different maps is fine', () => {
  assert.deepEqual(workflowProblems('jobs:\n  a:\n    env: { X: 1 }\n  b:\n    env: { X: 1 }\n', 'ok.yml'), []);
});

test('the script exits 1 on a directory holding such workflows, .yml or .yaml, and names only those files', () => {
  const bad = join(ROOT, 'bad', '.github', 'workflows');
  mkdirSync(bad, { recursive: true });
  writeFileSync(join(bad, 'ci.yml'), TWO_ENVS);
  writeFileSync(join(bad, 'nightly.yaml'), 'on: push\nname: a\nname: b\n');
  writeFileSync(join(bad, 'ok.yml'), 'on: push\njobs: {}\n');
  writeFileSync(join(bad, 'notes.txt'), 'name: a\nname: b\n');
  assert.throws(() => execFileSync(process.execPath, [SCRIPT, bad], { encoding: 'utf8', stdio: 'pipe' }), (e) => {
    assert.equal(e.status, 1);
    assert.match(e.stderr, /ci\.yml:10:5: the key env appears twice in one map/);
    assert.match(e.stderr, /nightly\.yaml:3:1: the key name appears twice in one map/, 'a .yaml workflow is checked too');
    assert.doesNotMatch(e.stderr, /ok\.yml|notes\.txt/);
    return true;
  });
});

// A publish job as a release workflow writes one: the OIDC token, then an action by its major tag.
const PUBLISH = `name: release
on: workflow_dispatch
permissions:
  contents: read
jobs:
  publish:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4
      - uses: actions/setup-node@v4
      - run: npm publish
`;

test('a workflow that can hold an OIDC token and runs an action by tag is refused, by file, line and column', () => {
  assert.deepEqual(unpinnedActionProblems(PUBLISH, 'release.yml'), [
    'release.yml:13:15: actions/setup-node@v4 is an action by tag or branch: pin it to a full commit SHA, the version in a comment; release.yml holds id-token: write',
  ]);
  const pinnedAll = PUBLISH.replace('actions/setup-node@v4', 'actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4.4.0');
  assert.deepEqual(unpinnedActionProblems(pinnedAll, 'release.yml'), [], 'every action by a full commit SHA');
});

test('the token is held by a grant at the top or on any job, by write-all, or by a job left to the repository default', () => {
  assert.equal(holdsIdToken({ permissions: { 'id-token': 'write' }, jobs: { a: {} } }), true);
  assert.equal(holdsIdToken({ permissions: {}, jobs: { a: {}, b: { permissions: { 'id-token': 'write' } } } }), true, 'one job is enough');
  assert.equal(holdsIdToken({ permissions: 'write-all', jobs: { a: {} } }), true);
  assert.equal(holdsIdToken({ jobs: { a: { permissions: { contents: 'read' } }, b: {} } }), true, 'b declares nothing, under a workflow that declares nothing');
  assert.equal(holdsIdToken({ permissions: { contents: 'read' }, jobs: { a: {}, b: { permissions: { 'id-token': 'none' } } } }), false);
  assert.equal(holdsIdToken({ permissions: 'read-all', jobs: { a: {} } }), false);
  assert.equal(holdsIdToken({ jobs: { a: { permissions: { contents: 'read' } } } }), false, 'every job says what it holds');
});

test('a workflow that cannot hold the token may run an action by tag', () => {
  const ci = PUBLISH.replace('      id-token: write\n', '');
  assert.deepEqual(unpinnedActionProblems(ci, 'ci.yml'), []);
});

test('a local action is the checked-out commit; a Docker image needs its digest; a ref that is not 40 hex is a tag or branch', () => {
  assert.equal(unpinned('./.github/actions/x'), null);
  assert.equal(unpinned('actions/checkout@11d5960a326750d5838078e36cf38b85af677262'), null);
  assert.equal(unpinned('github/codeql-action/init@11d5960a326750d5838078e36cf38b85af677262'), null, 'an action in a folder of its repository');
  assert.equal(unpinned(`docker://alpine@sha256:${'a'.repeat(64)}`), null);
  assert.match(unpinned('docker://alpine:3.20'), /digest/);
  assert.match(unpinned('actions/checkout@v4.2.2'), /full commit SHA/);
  assert.match(unpinned('actions/checkout@main'), /full commit SHA/);
  assert.match(unpinned('actions/checkout@11d5960'), /full commit SHA/, 'a short SHA can be made to collide');
  assert.match(unpinned('actions/checkout'), /names no ref/);
});

test('a local composite action or reusable workflow the token workflow calls is checked too, at its own file and line', () => {
  const root = join(ROOT, 'local');
  mkdirSync(join(root, '.github', 'actions', 'setup'), { recursive: true });
  mkdirSync(join(root, '.github', 'workflows'), { recursive: true });
  writeFileSync(join(root, '.github', 'actions', 'setup', 'action.yml'), 'name: setup\nruns:\n  using: composite\n  steps:\n    - uses: actions/cache@v4\n');
  writeFileSync(join(root, '.github', 'workflows', 'build.yml'), 'on: workflow_call\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/upload-artifact@v4\n');
  const text = PUBLISH.replace('      - uses: actions/setup-node@v4\n', '      - uses: ./.github/actions/setup\n') + '  build:\n    uses: ./.github/workflows/build.yml\n  gone:\n    uses: ./.github/workflows/gone.yml\n';
  const problems = unpinnedActionProblems(text, 'release.yml', { root })
    .map((problem) => problem.replace(/^[^:]*?\/(\.github\/)/, '$1'));
  assert.deepEqual(problems, [
    '.github/actions/setup/action.yml:5:13: actions/cache@v4 is an action by tag or branch: pin it to a full commit SHA, the version in a comment; release.yml holds id-token: write',
    '.github/workflows/build.yml:6:15: actions/upload-artifact@v4 is an action by tag or branch: pin it to a full commit SHA, the version in a comment; release.yml holds id-token: write',
    'release.yml:18:11: ./.github/workflows/gone.yml is not in the repository, so its actions cannot be checked',
  ]);
});

test('a pinned action reused by a YAML alias passes, and one by tag is refused at the alias', () => {
  const sha = 'actions/checkout@11d5960a326750d5838078e36cf38b85af677262';
  const reused = PUBLISH.replace(`      - uses: ${sha} # v4\n`, `      - uses: &checkout ${sha} # v4\n      - uses: *checkout\n`).replace('actions/setup-node@v4', 'actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020');
  assert.deepEqual(unpinnedActionProblems(reused, 'release.yml'), []);
  const tagged = PUBLISH.replace(`      - uses: ${sha} # v4\n`, '      - uses: &checkout actions/checkout@v4\n      - uses: *checkout\n').replace('actions/setup-node@v4', 'actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020');
  assert.deepEqual(unpinnedActionProblems(tagged, 'release.yml').map((problem) => problem.split(' is ')[0]), ['release.yml:12:25: actions/checkout@v4', 'release.yml:13:15: actions/checkout@v4'], 'the anchored value and the alias, each at its own place');
});

test('a local Docker action runs its image by digest, and a Dockerfile it builds names by digest each image it starts from, copies from or mounts', () => {
  const root = join(ROOT, 'docker');
  const digest = `@sha256:${'b'.repeat(64)}`;
  const action = (dir, image) => { mkdirSync(join(root, '.github', 'actions', dir), { recursive: true }); writeFileSync(join(root, '.github', 'actions', dir, 'action.yml'), `name: ${dir}\nruns:\n  using: docker\n  image: ${image}\n`); };
  action('tagged', 'docker://ghcr.io/owner/image:latest');
  action('digest', `docker://ghcr.io/owner/image${digest}`);
  action('built', 'Dockerfile');
  writeFileSync(join(root, '.github', 'actions', 'built', 'Dockerfile'), `FROM node:24 AS build\nRUN true\nFROM --platform=linux/amd64 alpine${digest}\nCOPY --from=build /a /a\nCOPY --from=0 /b /b\nCOPY --from=ghcr.io/owner/tools:1 /t /t\nCOPY --from=ghcr.io/owner/tools${digest} /u /u\nRUN --mount=type=bind,from=busybox:latest,target=/m true\nFROM build\nFROM scratch\n`);
  action('missing', 'Dockerfile.gone');
  const text = PUBLISH.replace('      - uses: actions/setup-node@v4\n', ['tagged', 'digest', 'built', 'missing'].map((dir) => `      - uses: ./.github/actions/${dir}\n`).join(''));
  const problems = unpinnedActionProblems(text, 'release.yml', { root })
    .map((problem) => problem.replace(/^[^:]*?\/(\.github\/)/, '$1'));
  assert.deepEqual(problems, [
    '.github/actions/tagged/action.yml:4:10: docker://ghcr.io/owner/image:latest is a Docker image by tag: pin it to its digest (@sha256:...); release.yml holds id-token: write',
    '.github/actions/built/Dockerfile:1:1: FROM node:24 is an image by tag: pin it to its digest (@sha256:...); release.yml holds id-token: write',
    '.github/actions/built/Dockerfile:6:1: --from ghcr.io/owner/tools:1 is an image by tag: pin it to its digest (@sha256:...); release.yml holds id-token: write',
    '.github/actions/built/Dockerfile:8:1: --mount from busybox:latest is an image by tag: pin it to its digest (@sha256:...); release.yml holds id-token: write',
    '.github/actions/missing/action.yml:4:10: Dockerfile.gone is not in the repository, so its base images cannot be checked',
  ]);
});

test('the script exits 1 on a token workflow with an action by tag, and names it', () => {
  const dir = join(ROOT, 'oidc', '.github', 'workflows');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'release.yml'), PUBLISH);
  writeFileSync(join(dir, 'ci.yml'), PUBLISH.replace('      id-token: write\n', ''));
  assert.throws(() => execFileSync(process.execPath, [SCRIPT, dir], { encoding: 'utf8', stdio: 'pipe' }), (e) => {
    assert.equal(e.status, 1);
    assert.match(e.stderr, /workflows: 1 problem\(s\):\n.*release\.yml:13:15: actions\/setup-node@v4 is an action by tag or branch/);
    return true;
  });
});

// The repository's own workflows: this test runs with the release tests in CI, so a duplicate key, or an action by tag in a
// workflow that holds an OIDC token (release.yml publishes to npm and PyPI with one), never lands.
test("this repository's workflows, every one of them, have no duplicate key, all parse, and pin every action where they can hold an OIDC token", () => {
  const workflows = readdirSync(fileURLToPath(new URL('../.github/workflows/', import.meta.url))).filter((name) => /\.ya?ml$/.test(name));
  assert.ok(workflows.length > 0);
  const out = execFileSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
  assert.equal(out, `workflows checked: ${workflows.length} files, no duplicate key, every action pinned by commit where an OIDC token can be held\n`);
});
