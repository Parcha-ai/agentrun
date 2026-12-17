import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, readdirSync } from 'node:fs';
import { packPackage } from './pack-packages.mjs';
import { npmTree } from './pnpm-lock.mjs';
import { fold } from './changes.mjs';
import { checkManifest, launcherPins, checkNotice, checkPublished, noticeAppendices, checkReleaseAudit, checkReleaseDispatch, checkReleaseTree, heldPackages, listedPackages, ownVersionPackages, releasePackages, releasePackageNames, releasePreflight } from './release-preflight.mjs';

const exec = promisify(execFile);
const version = '0.1.0-beta.1';
const license = `MIT License\n\nCopyright (c) 2026 Example\n\nPermission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.\n`;
const manifest = directory => ({ name: releasePackageNames[directory], ...(heldPackages.includes(directory) ? { private: true } : {}), version: ownVersionPackages.includes(directory) ? '0.3.0' : version, license: 'MIT', type: 'module', files: ['dist', 'LICENSE'],
  repository: { type: 'git', url: 'git+https://github.com/Parcha-ai/agentrun.git', directory: `packages/${directory}` },
  homepage: 'https://agentrun.ai', bugs: { url: 'https://github.com/Parcha-ai/agentrun/issues' }, publishConfig: { access: 'public', tag: 'beta' },
  ...(directory === 'agentrun' ? { dependencies: { '@parcha/agentrun-serve': version } } : directory === 'eve'
    ? { dependencies: { '@parcha/agentrun-dsl': version, '@parcha/agentrun-client': version } }
    : directory === 'dsl' || directory === 'client' || directory === 'computer' || directory === 'pi-browser' || directory === 'import' || directory === 'web' ? {} : { dependencies: { '@parcha/agentrun-dsl': version } }),
});
const putJson = (path, value) => writeFile(path, JSON.stringify(value));
/** Holds `directory` in the checked tree (its manifest says "private": true), whatever this checkout holds, and records the
 *  tree's packages again. */
async function holdInTree(root, directory) {
  const path = join(root, 'packages', directory, 'package.json');
  await putJson(path, { ...JSON.parse(await readFile(path, 'utf8')), private: true });
  await recordPackages(root);
}
let baseline;
before(async () => {
  baseline = await mkdtemp(join(tmpdir(), 'agentrun-release-fixture-'));
  await mkdir(join(baseline, '.release/packages'), { recursive: true });
  await putJson(join(baseline, 'package.json'), { version, license: 'MIT', private: true });
  await writeFile(join(baseline, 'LICENSE'), license);
  await writeFile(join(baseline, 'CHANGELOG.md'), `# Changelog\n\n## Unreleased\n\n## ${version}, 2026-01-01\n\n- First.\n`);
  for (const directory of listedPackages) {
    const cwd = join(baseline, 'packages', directory);
    await mkdir(join(cwd, 'dist'), { recursive: true });
    await putJson(join(cwd, 'package.json'), manifest(directory));
    await writeFile(join(cwd, 'LICENSE'), license);
    await writeFile(join(cwd, 'dist/index.js'), 'export const fixture = true;\n');
  }
  await recordPackages(baseline);
});
// npm pack, once per listed package: 18 packs, 13 times in this file, which took most of its 257 s on CI one after another. They
// run side by side, at most one per CPU, and the receipt keeps the release map's order.
const packOne = async (root, directory) => {
  const [packed] = JSON.parse((await exec('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', join(root, '.release/packages')], { cwd: join(root, 'packages', directory) })).stdout);
  const sha256 = createHash('sha256').update(await readFile(join(root, '.release/packages', packed.filename))).digest('hex');
  return { name: packed.name, version: packed.version, filename: packed.filename, sha256 };
};
async function recordPackages(root) {
  const packages = new Array(listedPackages.length);
  let next = 0;
  let failed = false;
  // After a failed pack no worker takes another, and every pack still running ends before the error goes on: the fixture's
  // cleanup must not remove a directory a pack is still writing.
  const worker = async () => {
    while (!failed && next < listedPackages.length) {
      const at = next++;
      try { packages[at] = await packOne(root, listedPackages[at]); } catch (error) { failed = true; throw error; }
    }
  };
  const settled = await Promise.allSettled(Array.from({ length: Math.min(availableParallelism(), listedPackages.length) }, worker));
  const refused = settled.find((outcome) => outcome.status === 'rejected');
  if (refused) throw refused.reason;
  await putJson(join(root, '.release/verification.json'), { status: 'passed', packages,
    runtimeSmoke: { core: true, jev: true, browser: true, serve: true, decisions: true, adapters: true, computer: true, import: true, web: true, client: true, wrapped: true, eve: true, network: 'prohibited', workflowUi: { react18: true, react19: true } }, audit: { vulnerabilities: { high: 0, critical: 0 } } });
}
after(async () => { await rm(baseline, { recursive: true, force: true }); });
async function fixture(fn) {
  const root = await mkdtemp(join(tmpdir(), 'agentrun-release-case-'));
  try { await cp(baseline, root, { recursive: true }); await fn(root); }
  finally { await rm(root, { recursive: true, force: true }); }
}
// Every package is on npm already: the tests never ask the registry (see the npm tests below for the gate itself).
const published = async () => '0.1.0-beta.1';
const preflight = (root, npmView = published) => releasePreflight(root, `v${version}`, { checkGit: false, npmView });
/** What execFile rejects with when `npm view` fails: npm's exit status, its output on stderr. */
const npmFailure = stderr => Object.assign(new Error(`Command failed: npm view\n${stderr}`), { code: 1, stdout: '', stderr });
const notFound = name => npmFailure(`npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/${name.replace('/', '%2f')} - Not found\nnpm error 404\nnpm error 404  '${name}@*' is not in this registry.\n`);
const absent = (...names) => async name => { if (names.includes(name)) throw notFound(name); return '0.1.0-beta.1'; };

test('provenance requires both the dispatch tag and SHA to match checked-out source', () => {
  const tag = `v${version}`, commit = 'a'.repeat(40);
  checkReleaseDispatch(tag, commit, { GITHUB_REF: `refs/tags/${tag}`, GITHUB_SHA: commit });
  assert.throws(() => checkReleaseDispatch(tag, commit, { GITHUB_REF: 'refs/heads/main', GITHUB_SHA: commit }), /requested release tag/);
  assert.throws(() => checkReleaseDispatch(tag, commit, { GITHUB_REF: `refs/tags/${tag}`, GITHUB_SHA: 'b'.repeat(40) }), /Dispatch SHA/);
});

test('a failed TypeScript floor rerun replaces stale success evidence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentrun-floor-failure-'));
  try {
    await mkdir(join(root, 'scripts'));
    await mkdir(join(root, '.release'));
    await mkdir(join(root, 'bin'));
    await cp(new URL('./check-typescript-floor.mjs', import.meta.url), join(root, 'scripts/check-typescript-floor.mjs'));
    await cp(new URL('./npm-command.mjs', import.meta.url), join(root, 'scripts/npm-command.mjs'));
    await writeFile(join(root, '.release/typescript-floor.json'), '{"status":"passed"}');
    // An npm that fails, as the CLI script npm names under `npm run` (npm_execpath).
    await writeFile(join(root, 'bin/npm-cli.cjs'), 'process.exit(1);\n');
    await assert.rejects(exec(process.execPath, ['scripts/check-typescript-floor.mjs'], { cwd: root, env: { ...process.env, npm_execpath: join(root, 'bin/npm-cli.cjs') } }));
    assert.equal(JSON.parse(await readFile(join(root, '.release/typescript-floor.json'), 'utf8')).status, 'failed');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('release plan binds the exact verified tarballs in dependency order', () => fixture(async root => {
  const plan = await preflight(root);
  assert.deepEqual(plan.packages.map(pkg => pkg.directory), releasePackages);
  assert.deepEqual(plan.packages.map(pkg => pkg.name), ['@parcha/agentrun-dsl', '@parcha/agentrun-jev', '@parcha/pi-browser', '@parcha/agentrun-import', '@parcha/agentrun-web', '@parcha/agentrun-decisions', '@parcha/agentrun-computer', '@parcha/agentrun-client', '@parcha/agentrun-wrapped', '@parcha/agentrun-workflow-ui', '@parcha/agentrun-kernel', '@parcha/agentrun-harness-claude', '@parcha/agentrun-harness-codex', '@parcha/agentrun-harness-acp', '@parcha/agentrun-serve', '@parcha/agentrun']);
  assert.deepEqual(plan.packages.map(pkg => pkg.filename), [`parcha-agentrun-dsl-${version}.tgz`, `parcha-agentrun-jev-${version}.tgz`, `parcha-pi-browser-${version}.tgz`, `parcha-agentrun-import-${version}.tgz`, `parcha-agentrun-web-${version}.tgz`, `parcha-agentrun-decisions-${version}.tgz`, `parcha-agentrun-computer-${version}.tgz`, `parcha-agentrun-client-${version}.tgz`, `parcha-agentrun-wrapped-${version}.tgz`, `parcha-agentrun-workflow-ui-${version}.tgz`, `parcha-agentrun-kernel-${version}.tgz`, `parcha-agentrun-harness-claude-${version}.tgz`, `parcha-agentrun-harness-codex-${version}.tgz`, `parcha-agentrun-harness-acp-${version}.tgz`, `parcha-agentrun-serve-${version}.tgz`, 'parcha-agentrun-0.3.0.tgz']);
  assert.ok(plan.packages.every(pkg => /^sha512-/.test(pkg.integrity) && /^[a-f0-9]{64}$/.test(pkg.sha256)));
}));
test('unlicensed source and inconsistent tags fail before publication', () => fixture(async root => {
  await assert.rejects(releasePreflight(root, 'v0.1.0', { checkGit: false, npmView: published }), /Tag must match/);
  await putJson(join(root, 'package.json'), { version, license: 'UNLICENSED' });
  await assert.rejects(preflight(root), /approved MIT or Apache/);
}));
test('public identity, exact dependencies and beta-only policy are mandatory', () => {
  for (const [key, value, reason] of [['repository', undefined, /repository metadata/], ['bugs', undefined, /issue tracker/], ['publishConfig', { access: 'public', tag: 'latest' }, /only publishes beta/], ['version', '0.1.0', /versions must match/], ['license', 'UNLICENSED', /approved root license/], ['dependencies', { '@parcha/agentrun-dsl': '^0.1.0' }, /exact release version/]]) {
    assert.throws(() => checkManifest({ ...manifest('jev'), [key]: value }, 'jev', version, 'MIT'), reason);
  }
});
test('a package with a pack stage is released from the staged archive it was verified as, which the repack lays the same way', () => fixture(async root => {
  // serve's scripts/pack-stage.mjs lays its dist bundled; a repack of the package's own folder would be other bytes.
  await mkdir(join(root, 'packages/serve/scripts'), { recursive: true });
  await copyFile(fileURLToPath(new URL('./fixtures/pack-stage.mjs', import.meta.url)), join(root, 'packages/serve/scripts/pack-stage.mjs'));
  const packed = await packPackage(root, 'serve', join(root, '.release/packages'));
  const sha256 = createHash('sha256').update(await readFile(join(root, '.release/packages', packed.filename))).digest('hex');
  const receipt = JSON.parse(await readFile(join(root, '.release/verification.json'), 'utf8'));
  const serve = receipt.packages.find(entry => entry.name === releasePackageNames.serve);
  assert.equal(serve.filename, packed.filename);
  assert.notEqual(serve.sha256, sha256, 'the staged archive is other bytes than a pack of the folder');
  serve.sha256 = sha256;
  await putJson(join(root, '.release/verification.json'), receipt);
  const plan = await preflight(root);
  assert.equal(plan.packages.find(entry => entry.name === releasePackageNames.serve).sha256, sha256);
}));

test('a changed archive is not released with an older receipt', () => fixture(async root => {
  await writeFile(join(root, '.release/packages', `parcha-agentrun-dsl-${version}.tgz`), 'changed');
  await assert.rejects(preflight(root), /archive bytes changed/);
}));
test('a changed build cannot reuse previously verified package bytes', () => fixture(async root => {
  await writeFile(join(root, 'packages/dsl/dist/index.js'), 'export const fixture = false;\n');
  await assert.rejects(preflight(root), /Current package contents differ/);
}));
// The release's verify job publishes the merge queue's archives of the tag's tree as they are (release-prebuilt.mjs --trust): it built
// nothing, so there is no build to repack. The tree the queue cut is the tag's instead, and the archives' changelogs are the fold's.
const tree = 'a'.repeat(40);
const queued = (root, options = {}) => releasePreflight(root, `v${version}`, { checkGit: false, npmView: published, queueVerified: tree, ...options });
test('the queue\'s archives of this tree are released with no build to repack', () => fixture(async root => {
  await writeFile(join(root, '.release/tree'), `${tree}\n`);
  await rm(join(root, 'packages/dsl/dist'), { recursive: true });
  const plan = await queued(root);
  const receipt = JSON.parse(await readFile(join(root, '.release/verification.json'), 'utf8'));
  assert.deepEqual(plan.packages.map(entry => entry.sha256), receipt.packages.filter(entry => plan.packages.some(planned => planned.name === entry.name)).map(entry => entry.sha256));
  assert.equal(plan.queueVerified, tree);
}));
test('the queue\'s archives of another tree, or of none, are not released as this tag\'s', () => fixture(async root => {
  await assert.rejects(queued(root), /The merge queue's archives name no tree/);
  await writeFile(join(root, '.release/tree'), `${'b'.repeat(40)}\n`);
  await assert.rejects(queued(root), /The merge queue cut the tree b{40}, not this tag's a{40}/);
}));
test('the queue\'s archives still carry the bytes it verified', () => fixture(async root => {
  await writeFile(join(root, '.release/tree'), `${tree}\n`);
  await writeFile(join(root, '.release/packages', `parcha-agentrun-dsl-${version}.tgz`), 'changed');
  await assert.rejects(queued(root), /archive bytes changed/);
}));
test('a queue archive\'s changelog is the one this checkout folded', () => fixture(async root => {
  await writeFile(join(root, '.release/tree'), `${tree}\n`);
  await writeFile(join(root, 'packages/dsl/CHANGELOG.md'), '# Changelog\n\n## Unreleased\n\n## 0.0.1\n\n- Packed.\n');
  await putJson(join(root, 'packages/dsl/package.json'), { ...manifest('dsl'), files: ['dist', 'CHANGELOG.md'] });
  await recordPackages(root);
  await writeFile(join(root, '.release/tree'), `${tree}\n`);
  await queued(root);
  await writeFile(join(root, 'packages/dsl/CHANGELOG.md'), '# Changelog\n\n## Unreleased\n\n## 0.0.1\n\n- Folded otherwise.\n');
  await assert.rejects(queued(root), /@parcha\/agentrun-dsl's packed CHANGELOG.md is not this checkout's/);
}));
test('an added root notice must also be packed', () => fixture(async root => {
  await writeFile(join(root, 'NOTICE'), 'Example attribution\n');
  await assert.rejects(preflight(root), /NOTICE/);
}));
test('even a hash-matching verified archive is refused without its license', () => fixture(async root => {
  const staging = join(root, 'license-free');
  await mkdir(join(staging, 'package/dist'), { recursive: true });
  await cp(join(root, 'packages/dsl/package.json'), join(staging, 'package/package.json'));
  await cp(join(root, 'packages/dsl/dist/index.js'), join(staging, 'package/dist/index.js'));
  const archive = join(root, '.release/packages', `parcha-agentrun-dsl-${version}.tgz`);
  await exec('tar', ['-czf', archive, '-C', staging, 'package']);
  const receiptPath = join(root, '.release/verification.json');
  const receipt = JSON.parse(await readFile(receiptPath));
  receipt.packages.find(pkg => pkg.name === '@parcha/agentrun-dsl').sha256 = createHash('sha256').update(await readFile(archive)).digest('hex');
  await putJson(receiptPath, receipt);
  await assert.rejects(preflight(root), /LICENSE/);
}));
test('incomplete or unsuccessful verification cannot approve release', () => fixture(async root => {
  const path = join(root, '.release/verification.json');
  const receipt = JSON.parse(await readFile(path));
  await putJson(path, { ...receipt, runtimeSmoke: { core: true, jev: true, network: 'prohibited' } });
  await assert.rejects(preflight(root), /All installed package smoke checks/);
  await putJson(path, { ...receipt, packages: receipt.packages.slice(0, 2) });
  await assert.rejects(preflight(root), new RegExp(`exactly ${listedPackages.length} verified packages`));
  await putJson(path, { ...receipt, status: 'failed' });
  await assert.rejects(preflight(root), /verification must pass/);
  await putJson(path, { ...receipt, audit: { vulnerabilities: { high: 1, critical: 0 } } });
  await assert.rejects(preflight(root), /High dependency advisories/);
}));

test('a receipt names every installed package smoke, the browser one included, and verify-packages checks that same set', () => fixture(async root => {
  const path = join(root, '.release/verification.json');
  const receipt = JSON.parse(await readFile(path));
  assert.equal((await preflight(root)).status, 'passed', 'the receipt verify-packages writes, with browser: true, passes');
  const { browser: _, ...withoutBrowser } = receipt.runtimeSmoke;
  await putJson(path, { ...receipt, runtimeSmoke: withoutBrowser });
  await assert.rejects(preflight(root), /All installed package smoke checks/);
  // The computer package's smoke: its root and its ./mount subpath, which loads no provider.
  const { computer: __, ...withoutComputer } = receipt.runtimeSmoke;
  await putJson(path, { ...receipt, runtimeSmoke: withoutComputer });
  await assert.rejects(preflight(root), /All installed package smoke checks/);
  // The session readers' smoke: usage normalized, the three sources, an empty home read.
  const { import: ____, ...withoutImport } = receipt.runtimeSmoke;
  await putJson(path, { ...receipt, runtimeSmoke: withoutImport });
  await assert.rejects(preflight(root), /All installed package smoke checks/);
  // The web package's smoke: the Parallel fee for a page, a refusal caught as one, and a page read with no guard refused.
  const { web: _____, ...withoutWeb } = receipt.runtimeSmoke;
  await putJson(path, { ...receipt, runtimeSmoke: withoutWeb });
  await assert.rejects(preflight(root), /All installed package smoke checks/);
  const { wrapped: ______, ...withoutWrapped } = receipt.runtimeSmoke;
  await putJson(path, { ...receipt, runtimeSmoke: withoutWrapped });
  await assert.rejects(preflight(root), /All installed package smoke checks/);
  const { eve: ___, ...withoutEve } = receipt.runtimeSmoke;
  await putJson(path, { ...receipt, runtimeSmoke: withoutEve });
  await assert.rejects(preflight(root), /All installed package smoke checks/, 'held extensions still require their installed runtime smoke');
  assert.match(readFileSync(new URL('./verify-packages.mjs', import.meta.url), 'utf8'), /assert\.deepEqual\(smoke, runtimeSmokeChecks\);/, 'verify-packages asserts its smoke against the set the preflight requires');
}));

test('a high advisory blocks publication, with no exception to admit it: missing, mismatched or unlisted reports block too', () => fixture(async root => {
  const advisory = id => ({ url: `https://github.com/advisories/${id}`, severity: 'high' });
  const entry = (overrides = {}) => ({ severity: 'high', nodes: ['node_modules/@earendil-works/pi-coding-agent/node_modules/brace-expansion'],
    via: ['GHSA-qhr7-859c-m2p7', 'GHSA-6j4f-fj2g-mc7p', 'GHSA-q2hr-2g5m-vwhr'].map(advisory), ...overrides });
  const counts = { info: 0, low: 0, moderate: 0, high: 1, critical: 0, total: 1 };
  const report = vulnerabilities => putJson(join(root, '.release/npm-audit.json'), { vulnerabilities, metadata: { vulnerabilities: counts } });
  const before = Date.parse('2026-10-02T00:00:00Z');
  await assert.rejects(checkReleaseAudit(root, counts, before), /High dependency advisories block publication; .release\/npm-audit.json is missing/);
  // The real list holds no brace-expansion exception (audit-exceptions.mjs): the copy an expired one named blocks.
  await report({ 'brace-expansion': entry() });
  await assert.rejects(checkReleaseAudit(root, counts, before), /High dependency advisories/);
  await report({ 'brace-expansion': entry({ nodes: ['node_modules/brace-expansion'] }) });
  await assert.rejects(checkReleaseAudit(root, counts, before), /High dependency advisories/);
  await assert.rejects(checkReleaseAudit(root, { ...counts, high: 2, total: 2 }, before), /differs from the verification receipt/);
  await report({});
  await assert.rejects(checkReleaseAudit(root, counts, before), /npm audit counts high or critical advisories it does not list/);
}));

test('with report (AGENTRUN_AUDIT=report) an advisory no exception accepts is answered, not thrown; a missing or mismatched report still stops publication', () => fixture(async root => {
  const entry = { severity: 'critical', nodes: ['node_modules/brace-expansion'], via: [{ url: 'https://github.com/advisories/GHSA-qhr7-859c-m2p7', severity: 'critical' }] };
  const counts = { info: 0, low: 0, moderate: 0, high: 0, critical: 1, total: 1 };
  const report = { report: true };
  await assert.rejects(checkReleaseAudit(root, counts, Date.now(), {}, report), /.release\/npm-audit.json is missing/);
  await putJson(join(root, '.release/npm-audit.json'), { vulnerabilities: { 'brace-expansion': entry }, metadata: { vulnerabilities: counts } });
  await assert.rejects(checkReleaseAudit(root, { ...counts, critical: 2, total: 2 }, Date.now(), {}, report), /differs from the verification receipt/);
  assert.deepEqual(await checkReleaseAudit(root, counts, Date.now(), {}, report), { accepted: [], blocking: [{ package: 'brace-expansion', severity: 'critical' }] });
  await assert.rejects(checkReleaseAudit(root, counts, Date.now()), /Critical dependency advisories block publication/, 'without report it blocks');
}));

test("publication reads the consumer's installed versions from the receipt for a requiredBy exception", () => fixture(async root => {
  const tar = { severity: 'critical', isDirect: false, effects: ['e2b'], nodes: ['node_modules/tar'],
    via: [{ url: 'https://github.com/advisories/GHSA-25mm-r35j-6hgm', severity: 'critical' }] };
  const e2b = { severity: 'critical', isDirect: false, effects: [], nodes: ['node_modules/e2b'], via: ['tar'] };
  const counts = { info: 0, low: 0, moderate: 0, high: 0, critical: 2, total: 2 };
  await putJson(join(root, '.release/npm-audit.json'), { vulnerabilities: { tar, e2b }, metadata: { vulnerabilities: counts } });
  const now = Date.parse('2026-12-01T12:00:00Z');
  // audit-exceptions.mjs lists none today: the test names one of its own, scoped to the consumer's installed version.
  const exceptions = [{ package: 'tar', requiredBy: { e2b: '2.63.0' }, advisories: ['GHSA-25mm-r35j-6hgm'], expires: '2026-12-31' }];
  await checkReleaseAudit(root, counts, now, { 'node_modules/tar': '7.5.22', 'node_modules/e2b': '2.63.0' }, { exceptions });
  await assert.rejects(checkReleaseAudit(root, counts, now, {}, { exceptions }), /Critical dependency advisories block publication/, 'no installed versions, no exception');
  await assert.rejects(checkReleaseAudit(root, counts, now, { 'node_modules/e2b': '2.64.0' }, { exceptions }), /Critical dependency advisories block publication/);
  await assert.rejects(checkReleaseAudit(root, counts, now, { 'node_modules/tar': '7.5.22', 'node_modules/e2b': '2.63.0' }), /Critical dependency advisories block publication/, 'the shipped list accepts nothing');
}));

test('the release path runs the audit check on the receipt it publishes', () => fixture(async root => {
  const counts = { info: 0, low: 0, moderate: 0, high: 1, critical: 0, total: 1 };
  const path = join(root, '.release/verification.json');
  await putJson(path, { ...JSON.parse(await readFile(path)), audit: { vulnerabilities: counts } });
  const vulnerabilities = { 'brace-expansion': { severity: 'high', nodes: ['node_modules/brace-expansion'],
    via: ['GHSA-qhr7-859c-m2p7'].map(id => ({ url: `https://github.com/advisories/${id}`, severity: 'high' })) } };
  await putJson(join(root, '.release/npm-audit.json'), { vulnerabilities, metadata: { vulnerabilities: { ...counts, high: 2, total: 2 } } });
  await assert.rejects(preflight(root), /differs from the verification receipt/);
  await putJson(join(root, '.release/npm-audit.json'), { vulnerabilities, metadata: { vulnerabilities: counts } });
  await assert.rejects(preflight(root), /High dependency advisories/);
}));

test('Apache release preserves the approved root license and notices in every archive', () => fixture(async root => {
  const apache = await readFile(new URL('../LICENSE', import.meta.url), 'utf8');
  const notice = 'Copyright 2026 Example Company\n';
  await putJson(join(root, 'package.json'), { version, license: 'Apache-2.0', private: true });
  await writeFile(join(root, 'LICENSE'), apache);
  await writeFile(join(root, 'NOTICE'), notice);
  for (const directory of listedPackages) {
    const cwd = join(root, 'packages', directory);
    await putJson(join(cwd, 'package.json'), { ...manifest(directory), license: 'Apache-2.0', files: ['dist', 'LICENSE', 'NOTICE'] });
    await writeFile(join(cwd, 'LICENSE'), apache);
    await writeFile(join(cwd, 'NOTICE'), notice);
  }
  await recordPackages(root);
  const plan = await preflight(root);
  assert.equal(plan.license, 'Apache-2.0');
  assert.deepEqual(plan.packages.map(pkg => pkg.name), ['@parcha/agentrun-dsl', '@parcha/agentrun-jev', '@parcha/pi-browser', '@parcha/agentrun-import', '@parcha/agentrun-web', '@parcha/agentrun-decisions', '@parcha/agentrun-computer', '@parcha/agentrun-client', '@parcha/agentrun-wrapped', '@parcha/agentrun-workflow-ui', '@parcha/agentrun-kernel', '@parcha/agentrun-harness-claude', '@parcha/agentrun-harness-codex', '@parcha/agentrun-harness-acp', '@parcha/agentrun-serve', '@parcha/agentrun']);
  await writeFile(join(root, 'packages/pi-browser/NOTICE'), `${notice}\nThird-party notice kept after the repository's.\n`);
  await recordPackages(root);
  assert.equal((await preflight(root)).packages.length, releasePackages.length, 'a published package may append third-party notices to the root NOTICE');
  // The root header must survive whole: a truncated header, or text run on from it without a blank line, is not an appended notice.
  for (const edited of ['Copyright 2026 Example\n\nThird-party notice.\n', `${notice.trimEnd()} and others\n\nThird-party notice.\n`, `${notice.trimEnd()}\nThird-party notice.\n`]) {
    await writeFile(join(root, 'packages/pi-browser/NOTICE'), edited);
    await recordPackages(root);
    await assert.rejects(preflight(root), /mismatched NOTICE/, edited);
  }
  await writeFile(join(root, 'packages/pi-browser/NOTICE'), notice);
  // A notice goes only where what it covers ships: dsl ships no third-party code, so a notice appended to its NOTICE is
  // refused, however whole the root header above it.
  await writeFile(join(root, 'packages/dsl/NOTICE'), `${notice}\nThird-party notice for something dsl does not ship.\n`);
  await recordPackages(root);
  await assert.rejects(preflight(root), /@parcha\/agentrun-dsl's NOTICE appends/);
  await writeFile(join(root, 'packages/dsl/NOTICE'), notice);
  await recordPackages(root);
  await writeFile(join(root, 'LICENSE'), 'Apache License\nVersion 2.0, January 2004\n' + 'x'.repeat(1000));
  await assert.rejects(preflight(root), /Apache license text is incomplete/);
  await writeFile(join(root, 'LICENSE'), apache);
  await writeFile(join(root, 'packages/dsl/NOTICE'), 'Different attribution\n');
  await recordPackages(root);
  await assert.rejects(preflight(root), /mismatched NOTICE/);
}));

test("this tree's NOTICEs keep the rule the preflight checks at release, and every package allowed an appendix carries one", () => {
  const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  const root = read('NOTICE');
  for (const directory of listedPackages) checkNotice(directory, read(`packages/${directory}/NOTICE`), root);
  for (const directory of Object.keys(noticeAppendices)) {
    assert.ok(listedPackages.includes(directory), `noticeAppendices names ${directory}, which is not a release package`);
    assert.notEqual(read(`packages/${directory}/NOTICE`).trim(), root.trim(), `${directory}'s NOTICE appends nothing: drop it from noticeAppendices`);
  }
});

const repoPackages = () => readdirSync(new URL('../packages', import.meta.url)).filter(name => !name.startsWith('.')).sort();
const repoManifest = name => JSON.parse(readFileSync(new URL(`../packages/${name}/package.json`, import.meta.url), 'utf8'));

test('the publish set is the explicit release map minus the held packages, and a package marked private is never in it', () => {
  for (const name of listedPackages) {
    const held = repoManifest(name).private === true;
    assert.equal(heldPackages.includes(name), held, `${name}: held exactly when its manifest says private`);
    assert.equal(releasePackages.includes(name), !held, `${name}: published exactly when it is not held`);
  }
  assert.deepEqual(releasePackages, listedPackages.filter(name => !heldPackages.includes(name)));
  // The views are published: a host app installs @parcha/agentrun-workflow-ui from npm. eve stays held.
  assert.deepEqual(heldPackages, ['eve']);
  // A held package keeps what a published one has, so lifting the hold removes the flag and nothing else.
  for (const name of heldPackages) assert.equal(repoManifest(name).publishConfig?.access, 'public');
});

test('publication order is dependency order, fixed by the release map and not by directory listing', () => {
  assert.deepEqual(listedPackages, ['dsl', 'jev', 'pi-browser', 'import', 'web', 'decisions', 'computer', 'client', 'wrapped', 'eve', 'workflow-ui', 'run-adapters', 'run-adapters-claude-agent', 'run-adapters-codex', 'run-adapters-acp', 'serve', 'agentrun'], 'dependencies before consumers, including the browser-safe Wrapped contract before its consumers, client/DSL before eve, the harness adapters before serve, and the npx command after serve');
  const names = new Map(listedPackages.map(directory => [releasePackageNames[directory], directory]));
  for (const directory of listedPackages) {
    for (const dependency of Object.keys(repoManifest(directory).dependencies ?? {})) {
      if (names.has(dependency)) assert.ok(listedPackages.indexOf(names.get(dependency)) < listedPackages.indexOf(directory), `${dependency} is published before ${releasePackageNames[directory]}, which depends on it`);
    }
  }
  assert.ok(releasePackages.every((directory, index) => index === 0 || listedPackages.indexOf(releasePackages[index - 1]) < listedPackages.indexOf(directory)), 'the publish set keeps that order');
});

test('eve follows its publication hold and requires matching client and DSL packages', () => {
  const { private: held, ...candidate } = repoManifest('eve');
  assert.equal(heldPackages.includes('eve'), held === true);
  assert.equal(releasePackages.includes('eve'), held !== true);
  assert.deepEqual(candidate.eve.extension.externalDependencies, ['@parcha/agentrun-dsl'], 'the extension carries its deployed asset requirement');
  checkManifest(candidate, 'eve', candidate.version, candidate.license);
  for (const dependency of ['@parcha/agentrun-client', '@parcha/agentrun-dsl']) {
    assert.throws(() => checkManifest({ ...candidate, dependencies: { ...candidate.dependencies, [dependency]: '^0.1.0' } },
      'eve', candidate.version, candidate.license), /exact release version/);
  }
});

test('a workspace package that is neither private nor in the release map fails the preflight; a private one does not', () => fixture(async root => {
  const extra = join(root, 'packages', 'pi-newcomer');
  await mkdir(extra, { recursive: true });
  await putJson(join(extra, 'package.json'), { name: '@parcha/pi-newcomer', version, license: 'MIT' });
  await assert.rejects(preflight(root), /pi-newcomer is neither private nor named in releasePackageNames/);
  await putJson(join(extra, 'package.json'), { name: '@parcha/pi-newcomer', version, license: 'MIT', private: true });
  assert.deepEqual((await preflight(root)).packages.map(pkg => pkg.directory), releasePackages, 'a private package needs no entry and is not published');
  assert.deepEqual(repoPackages().filter(name => repoManifest(name).private !== true || listedPackages.includes(name)), [...listedPackages].sort(), 'the repository lists every package it may publish; a private one outside the map (computer-bench) is never published');
}));

// The workflow's publish step, up to its checks: run in a directory whose scripts/release-preflight.mjs is the one given.
const publishStep = () => {
  const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
  const start = workflow.indexOf('set -euo pipefail', workflow.indexOf('Publish the release packages'));
  const end = workflow.indexOf('stop_check() {', start);
  assert.ok(start > 0 && end > start, 'the publish step reads its packages into a variable before checking them');
  return `${workflow.slice(start, end)}echo "would publish: $packages"\n`;
};
const runPublishStep = async (preflightModule) => {
  const run = cwd => exec('bash', ['-c', publishStep()], { cwd, env: { ...process.env, RELEASE_TAG: `v${version}` } }).then(out => ({ status: 0, ...out }), error => ({ status: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }));
  if (preflightModule === null) return run(fileURLToPath(new URL('..', import.meta.url)));
  const dir = await mkdtemp(join(tmpdir(), 'agentrun-publish-step-'));
  try {
    await mkdir(join(dir, 'scripts'));
    await writeFile(join(dir, 'scripts/release-preflight.mjs'), preflightModule);
    return await run(dir);
  } finally { await rm(dir, { recursive: true, force: true }); }
};

test('the release workflow reads the publish set into a variable, so a failed read fails the step instead of publishing nothing', async () => {
  const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
  assert.match(workflow, /packages="\$\(node --input-type=module -e "import \{ releasePackages \} from '\.\/scripts\/release-preflight\.mjs'; console\.log\(releasePackages\.join\(' '\)\)"\)"\n\s+\[ -n "\$packages" \] \|\| \{ echo 'empty publish set' >&2; exit 1; \}\n/);
  assert.doesNotMatch(workflow, /for package in \$\(/, 'errexit does not apply to a command substitution in a for-list');
  for (const name of listedPackages) assert.doesNotMatch(workflow, new RegExp(`for package in [^\\n]*\\b${name}\\b`), `${name} is not hard-coded in the publish loop`);
  // Run for real: the repository's own module prints the publish set; a module that throws, or prints nothing, stops the step before the loop.
  const ok = await runPublishStep(null);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, new RegExp(`would publish: ${releasePackages.join(' ')}\\n`));
  const thrown = await runPublishStep("throw new Error('the import failed');\n");
  assert.notEqual(thrown.status, 0, 'an import that throws fails the step');
  assert.doesNotMatch(thrown.stdout, /would publish/);
  const empty = await runPublishStep('export const releasePackages = [];\n');
  assert.notEqual(empty.status, 0, 'an empty publish set fails the step');
  assert.match(empty.stderr, /empty publish set/);
  assert.doesNotMatch(empty.stdout, /would publish/);
});

test('the held and published sets come from the tree being checked, not from the checkout the script runs in', () => fixture(async root => {
  const set = async (directory, change) => { const path = join(root, 'packages', directory, 'package.json'); const current = JSON.parse(await readFile(path, 'utf8')); const { private: _, ...rest } = current; await putJson(path, { ...rest, ...change }); };
  // A package held in the checked tree is out of the plan, at the workspace version, though this checkout publishes it.
  assert.ok(!heldPackages.includes('pi-browser'), 'this checkout publishes pi-browser');
  await set('pi-browser', { private: true });
  await recordPackages(root);
  const held = await preflight(root);
  assert.deepEqual(held.packages.map(pkg => pkg.directory), listedPackages.filter(directory => directory !== 'pi-browser' && !heldPackages.includes(directory)));
  await set('pi-browser', { private: true, version: '0.1.0-beta.2' });
  await assert.rejects(preflight(root), /Held package @parcha\/pi-browser must be at the workspace version/);
}));

test('a package on its own version line is checked, named and published at its own plain version, after the server it depends on; any other off the workspace version still stops the release', () => fixture(async root => {
  const plan = await preflight(root);
  const order = plan.packages.map(pkg => pkg.directory);
  assert.ok(order.indexOf('agentrun') > order.indexOf('serve'), 'npx cannot install the command before the server it depends on is published');
  const entry = plan.packages.find(pkg => pkg.directory === 'agentrun');
  assert.deepEqual([entry.name, entry.version, entry.filename], ['@parcha/agentrun', '0.3.0', 'parcha-agentrun-0.3.0.tgz']);
  await putJson(join(root, 'packages', 'agentrun', 'package.json'), { ...manifest('agentrun'), version: '0.3.1-beta.1' });
  await recordPackages(root);
  await assert.rejects(preflight(root), /@parcha\/agentrun is on its own version line, x\.y\.z; found 0\.3\.1-beta\.1/);
  await putJson(join(root, 'packages', 'agentrun', 'package.json'), manifest('agentrun'));
  await putJson(join(root, 'packages', 'jev', 'package.json'), { ...manifest('jev'), version: '0.3.0' });
  await recordPackages(root);
  await assert.rejects(preflight(root), /Package versions must match the workspace version/);
}));

test('npx @parcha/agentrun installs the server it was released with: @parcha/agentrun-serve at the release version, and nothing else but its pi pins', () => fixture(async root => {
  const pinned = manifest('agentrun');
  assert.doesNotThrow(() => checkManifest(pinned, 'agentrun', '0.3.0', 'MIT', version));
  for (const dependencies of [undefined, { '@parcha/agentrun-serve': '0.1.0-beta.0' }, { '@parcha/agentrun-serve': `^${version}` }, { '@parcha/agentrun-serve': 'latest' }, { '@parcha/agentrun-serve': version, 'left-pad': '1.0.0' }]) {
    const { dependencies: _, ...bare } = pinned;
    assert.throws(() => checkManifest({ ...bare, ...(dependencies ? { dependencies } : {}) }, 'agentrun', '0.3.0', 'MIT', version), /@parcha\/agentrun must depend on @parcha\/agentrun-serve at the release version 0\.1\.0-beta\.1, and on nothing else/, JSON.stringify(dependencies));
  }
  // The release preflight checks it on the tree: a release that bumps the workspace and not the command's pin stops.
  await putJson(join(root, 'packages', 'agentrun', 'package.json'), { ...pinned, dependencies: { '@parcha/agentrun-serve': '0.1.0-beta.0' } });
  await recordPackages(root);
  await assert.rejects(preflight(root), /@parcha\/agentrun must depend on @parcha\/agentrun-serve at the release version 0\.1\.0-beta\.1/);
  // This repository's own command pins its own server, and the pi packages the server takes by a range at the versions
  // this repository installs.
  const workspace = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const lock = npmTree(fileURLToPath(new URL('..', import.meta.url)));
  checkManifest(repoManifest('agentrun'), 'agentrun', repoManifest('agentrun').version, workspace.license, workspace.version, launcherPins(repoManifest('serve'), lock));
}));

/** A pnpm-lock.yaml whose root installs pi-ai at `version`, and nothing else. */
const piAiLock = (version) => `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    devDependencies:\n      '@earendil-works/pi-ai':\n        specifier: '*'\n        version: ${version}\n\npackages:\n\n  '@earendil-works/pi-ai@${version}':\n    resolution: {integrity: sha512-AAAA}\n\nsnapshots:\n\n  '@earendil-works/pi-ai@${version}': {}\n`;

test('npx @parcha/agentrun pins each pi package the server takes by a range, and each its pi TUI draws with, at the version the lockfile installs', () => fixture(async root => {
  const lock = { 'node_modules/@earendil-works/pi-ai': { version: '1.5.2' }, 'node_modules/@earendil-works/pi-durable': { version: '1.5.2' }, 'node_modules/@earendil-works/pi-coding-agent': { version: '1.5.2' }, 'node_modules/@earendil-works/pi-tui': { version: '1.5.2' } };
  const peers = { '@earendil-works/pi-ai': '*', '@earendil-works/pi-durable': '1.5.2', 'opencode-ai': '1.19.5' };
  // A ranged pi peer is pinned at the lock's version; an exact one installs as it is, and a peer outside pi is not ours to pin.
  assert.deepEqual(launcherPins({ peerDependencies: peers }, lock), { '@earendil-works/pi-ai': '1.5.2' });
  assert.deepEqual(launcherPins({ peerDependencies: { ...peers, '@earendil-works/pi-ai': '^1.5.0' } }, lock), { '@earendil-works/pi-ai': '1.5.2' });
  assert.deepEqual(launcherPins({}, lock), {});
  // A server that runs pi: the TUI's pi packages pinned too, pi-coding-agent at the server's own version, or two copies
  // would install; each one the lockfile installs.
  const tui = { '@earendil-works/pi-coding-agent': '1.5.2', '@earendil-works/pi-tui': '1.5.2' };
  assert.deepEqual(launcherPins({ peerDependencies: peers, dependencies: { '@earendil-works/pi-coding-agent': '1.5.2' } }, lock), { '@earendil-works/pi-ai': '1.5.2', ...tui });
  assert.throws(() => launcherPins({ dependencies: { '@earendil-works/pi-coding-agent': '1.5.1' } }, lock), /depends on @earendil-works\/pi-coding-agent at 1\.5\.1, and pnpm-lock\.yaml installs 1\.5\.2/);
  const { 'node_modules/@earendil-works/pi-tui': _tui, ...noTui } = lock;
  assert.throws(() => launcherPins({ dependencies: { '@earendil-works/pi-coding-agent': '1.5.2' } }, noTui), /@earendil-works\/pi-tui draws agentrun pi's TUI, and pnpm-lock\.yaml installs no @earendil-works\/pi-tui/);
  assert.throws(() => launcherPins({ peerDependencies: peers }, {}), /@earendil-works\/pi-ai is a peer of @parcha\/agentrun-serve at \*, and pnpm-lock\.yaml installs no @earendil-works\/pi-ai/);
  assert.throws(() => launcherPins({ peerDependencies: peers }, undefined), /pnpm-lock\.yaml installs no @earendil-works\/pi-ai/);

  const pins = { '@earendil-works/pi-ai': '1.5.2' };
  const pinned = { ...manifest('agentrun'), dependencies: { '@parcha/agentrun-serve': version, ...pins } };
  assert.doesNotThrow(() => checkManifest(pinned, 'agentrun', '0.3.0', 'MIT', version, pins));
  // The pin missing, at another version than the lock's (the newest, which npm would take), or as a range: each refused.
  for (const piAi of [undefined, '1.7.0', '*', '^1.5.2']) {
    const dependencies = { '@parcha/agentrun-serve': version, ...(piAi ? { '@earendil-works/pi-ai': piAi } : {}) };
    assert.throws(() => checkManifest({ ...pinned, dependencies }, 'agentrun', '0.3.0', 'MIT', version, pins),
      /@parcha\/agentrun must depend on @parcha\/agentrun-serve at the release version 0\.1\.0-beta\.1 and on @earendil-works\/pi-ai at 1\.5\.2, and on nothing else/, String(piAi));
  }

  // On the tree: the server takes pi-ai at "*", the lockfile installs 1.5.2, and the command pins another: the release stops.
  const serve = JSON.parse(await readFile(join(root, 'packages', 'serve', 'package.json'), 'utf8'));
  await putJson(join(root, 'packages', 'serve', 'package.json'), { ...serve, peerDependencies: { '@earendil-works/pi-ai': '*' } });
  await writeFile(join(root, 'pnpm-lock.yaml'), piAiLock('1.5.2'));
  await putJson(join(root, 'packages', 'agentrun', 'package.json'), { ...pinned, dependencies: { '@parcha/agentrun-serve': version, '@earendil-works/pi-ai': '1.7.0' } });
  await recordPackages(root);
  await assert.rejects(preflight(root), /@parcha\/agentrun must depend on @parcha\/agentrun-serve at the release version 0\.1\.0-beta\.1 and on @earendil-works\/pi-ai at 1\.5\.2, and on nothing else/);
  // The lockfile moved to 1.7.0 and the command did not: refused the same way, naming the lock's version.
  await writeFile(join(root, 'pnpm-lock.yaml'), piAiLock('1.7.0'));
  await putJson(join(root, 'packages', 'agentrun', 'package.json'), pinned);
  await recordPackages(root);
  await assert.rejects(preflight(root), /and on @earendil-works\/pi-ai at 1\.7\.0, and on nothing else/);
}));

test('the browser package is published: listed, not held, a release manifest at the workspace version, and in the plan after jev', () => fixture(async root => {
  assert.ok(releasePackages.includes('pi-browser') && !heldPackages.includes('pi-browser'), 'published from this checkout');
  const workspace = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  checkManifest(repoManifest('pi-browser'), 'pi-browser', workspace.version, workspace.license);
  const plan = (await preflight(root)).packages.map(pkg => pkg.name);
  assert.ok(plan.indexOf('@parcha/pi-browser') > plan.indexOf('@parcha/agentrun-jev'), 'in the plan, after the packages before it in the map');
}));

test('the computer package is published: listed, not held, a release manifest at the workspace version, pinning no release package, and in the plan after decisions', () => fixture(async root => {
  // agentrun-serve uses it at build time only: a devDependency, imported with `import type`, so its published archive
  // needs nothing of it. Published now so a later runtime import, moved to serve's dependencies, installs it from the registry.
  assert.ok(releasePackages.includes('computer') && !heldPackages.includes('computer'), 'published from this checkout');
  // A release manifest at the workspace version, the one every package shares.
  const workspace = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const computer = repoManifest('computer');
  checkManifest(computer, 'computer', workspace.version, workspace.license);
  // It depends on no package of the release.
  assert.deepEqual(Object.keys({ ...computer.dependencies, ...computer.peerDependencies, ...computer.optionalDependencies }).filter(name => name.startsWith('@parcha/')), []);
  const plan = (await preflight(root)).packages.map(pkg => pkg.directory);
  assert.ok(plan.indexOf('decisions') >= 0 && plan.indexOf('computer') > plan.indexOf('decisions'), 'in the plan, after decisions, the package before it in the map');
}));

test('the import package is published: listed, not held, a release manifest at the workspace version, pinning no release package, and in the plan before serve', () => fixture(async root => {
  // agentrun-serve reads a home's coding-agent sessions with it at runtime, so it is published with serve, before it.
  assert.ok(releasePackages.includes('import') && !heldPackages.includes('import'), 'published from this checkout');
  const workspace = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const sessions = repoManifest('import');
  checkManifest(sessions, 'import', workspace.version, workspace.license);
  assert.equal(repoManifest('serve').dependencies?.['@parcha/agentrun-import'], workspace.version, 'serve depends on it at the release version');
  // It depends on no package of the release.
  assert.deepEqual(Object.keys({ ...sessions.dependencies, ...sessions.peerDependencies, ...sessions.optionalDependencies }).filter(name => name.startsWith('@parcha/')), []);
  const plan = (await preflight(root)).packages.map(pkg => pkg.directory);
  assert.ok(plan.indexOf('import') > plan.indexOf('pi-browser') && plan.indexOf('import') < plan.indexOf('serve'), 'in the plan, after pi-browser and before serve');
}));

test('a release is refused while fragments remain or the changelog lacks the version', () => fixture(async root => {
  await preflight(root).then(result => assert.equal(result.status, 'passed'));
  await mkdir(join(root, 'changes'));
  await writeFile(join(root, 'changes/left-behind.md'), '---\npackages: repo\nkind: fix\n---\nA change nobody folded.\n');
  await assert.rejects(preflight(root), /Unfolded changelog fragments remain/);
  await rm(join(root, 'changes/left-behind.md'));
  await writeFile(join(root, 'CHANGELOG.md'), '# Changelog\n\n## Unreleased\n\n- Something.\n');
  await assert.rejects(preflight(root), /no section for 0\.1\.0-beta\.1/);
}));

test('the preflight passes on a tree the fold produced, for that tag', () => fixture(async root => {
  await writeFile(join(root, 'CHANGELOG.md'), '# Changelog\n\n## Unreleased\n\n- Held bullet.\n');
  await mkdir(join(root, 'changes'));
  await writeFile(join(root, 'changes/new.md'), '---\npackages: repo\nkind: feature\n---\nA new change.\n');
  await assert.rejects(preflight(root), /Unfolded changelog fragments remain/);
  await fold(root, version, '2026-01-02');
  const log = await readFile(join(root, 'CHANGELOG.md'), 'utf8');
  assert.match(log, /## Unreleased\n\n## 0\.1\.0-beta\.1 \(2026-01-02\)\n\n- Held bullet\.\n- A new change\. <!-- changes\/new\.md -->\n/);
  assert.equal((await preflight(root)).status, 'passed');
}));

/** A repository whose tag `v${version}` is the release pull request's fold plus two pull requests the queue merged before the tag. */
async function taggedRelease(fn) {
  const root = await mkdtemp(join(tmpdir(), 'agentrun-release-tree-'));
  // No background maintenance after a commit, as changes.test.mjs's repo(): it races the rm below.
  const git = (...args) => exec('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], { cwd: root });
  try {
    await putJson(join(root, 'package.json'), { version, private: true });
    await mkdir(join(root, 'packages/pi-browser'), { recursive: true });
    await putJson(join(root, 'packages/pi-browser/package.json'), { name: '@parcha/pi-browser', version });
    await writeFile(join(root, 'packages/pi-browser/CHANGELOG.md'), '# Changelog\n\n## Unreleased\n');
    await writeFile(join(root, 'CHANGELOG.md'), `# Changelog\n\n## Unreleased\n\n## ${version} (2026-01-02)\n\n- Folded by the release pull request.\n`);
    await mkdir(join(root, 'changes'));
    await writeFile(join(root, 'changes/README.md'), 'How to add a change.\n');
    await writeFile(join(root, 'changes/late-root.md'), '---\npackages: repo\nkind: fix\n---\nMerged after the fold.\n');
    await writeFile(join(root, 'changes/late-browser.md'), '---\npackages: @parcha/pi-browser\nkind: feature\n---\nA browser change merged after the fold.\n');
    await git('init', '-q'); await git('add', '-A'); await git('commit', '-q', '-m', 'the tagged commit'); await git('tag', `v${version}`);
    await fn(root, git);
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5 }); }
}

test('the release tree is the tag plus the fold: the fragments the tag carries are in this version\'s sections, and nothing else differs', () => taggedRelease(async root => {
  await assert.rejects(checkReleaseTree(root, `v${version}`, version), /These changelogs are not the fold of v0\.1\.0-beta\.1's fragments into 0\.1\.0-beta\.1/, 'unfolded');
  await fold(root, version, '2026-01-02');
  assert.deepEqual(await checkReleaseTree(root, `v${version}`, version), ['late-browser.md', 'late-root.md']);
  assert.match(await readFile(join(root, 'CHANGELOG.md'), 'utf8'), /## 0\.1\.0-beta\.1 \(2026-01-02\)\n\n- Folded by the release pull request\.\n- Merged after the fold\. <!-- changes\/late-root\.md -->\n/);
  assert.match(await readFile(join(root, 'packages/pi-browser/CHANGELOG.md'), 'utf8'), /## Unreleased\n\n## 0\.1\.0-beta\.1 \(2026-01-02\)\n\n- A browser change merged after the fold\. <!-- changes\/late-browser\.md -->\n/);
  // Anything besides the fold stops the release: an edited manifest, a new file, a changelog bullet taken out.
  await putJson(join(root, 'packages/pi-browser/package.json'), { name: '@parcha/pi-browser', version, edited: true });
  await assert.rejects(checkReleaseTree(root, `v${version}`, version), /must be the tagged commit plus the changelog fold/);
  await putJson(join(root, 'packages/pi-browser/package.json'), { name: '@parcha/pi-browser', version });
  await writeFile(join(root, 'stray.txt'), 'x\n');
  await assert.rejects(checkReleaseTree(root, `v${version}`, version), /must be the tagged commit plus the changelog fold/);
  await rm(join(root, 'stray.txt'));
  const folded = await readFile(join(root, 'CHANGELOG.md'), 'utf8');
  const late = '- Merged after the fold. <!-- changes/late-root.md -->\n';
  assert.ok(folded.includes(late));
  await writeFile(join(root, 'CHANGELOG.md'), folded.replace(late, ''));
  await assert.rejects(checkReleaseTree(root, `v${version}`, version), /These changelogs are not the fold of v0\.1\.0-beta\.1's fragments into 0\.1\.0-beta\.1; run node scripts\/changes\.mjs --fold/);
  await writeFile(join(root, 'CHANGELOG.md'), folded.replace(late, `${late}- And a line written at release time.\n`));
  await assert.rejects(checkReleaseTree(root, `v${version}`, version), /These changelogs are not the fold/, 'the fold plus a hand edit is not the fold');
  await writeFile(join(root, 'CHANGELOG.md'), folded.replace(late, '- Merged after the fold.\n'));
  await assert.rejects(checkReleaseTree(root, `v${version}`, version), /These changelogs are not the fold/, 'the fold\'s words without its marker are not the fold');
  await writeFile(join(root, 'CHANGELOG.md'), folded);
  assert.deepEqual(await checkReleaseTree(root, `v${version}`, version), ['late-browser.md', 'late-root.md']);
}));

test('a tag that carries no fragment needs a clean tree, as before', () => taggedRelease(async (root, git) => {
  await git('rm', '-q', 'changes/late-root.md', 'changes/late-browser.md');
  await git('commit', '-q', '-m', 'folded'); await git('tag', '-f', `v${version}`);
  assert.deepEqual(await checkReleaseTree(root, `v${version}`, version), []);
  await writeFile(join(root, 'CHANGELOG.md'), `# Changelog\n\n## Unreleased\n\n## ${version} (2026-01-02)\n\n- Folded by the release pull request.\n- Edited at release time.\n`);
  await assert.rejects(checkReleaseTree(root, `v${version}`, version), /These changelogs are not the fold/);
}));

test('the release workflow folds what its tag carries first, before the queue\'s archives are checked against it and before anything is built or packed, and the preflight checks it after', () => {
  // The build, the fold and the checks are .github/actions/release-archives, run by the verify job or by the merge queue's run.
  const archives = readFileSync(new URL('../.github/actions/release-archives/action.yml', import.meta.url), 'utf8');
  const inArchives = text => { const index = archives.indexOf(text); assert.ok(index > 0, `the archives action runs ${text}`); return index; };
  const foldStep = inArchives('run: node scripts/changes.mjs --fold "${RELEASE_VERSION#v}"');
  // The queue's archives are taken only when they pack this fold's changelogs (release-prebuilt.mjs --trust); nothing built reads
  // a changelog, and the daemon's bytes are of its own source (computerd.json).
  assert.ok(foldStep < inArchives('run: node scripts/release-prebuilt.mjs --trust'), 'before the queue\'s archives are checked');
  assert.ok(foldStep < inArchives('run: pnpm run build'), 'before anything is built');
  assert.ok(foldStep < inArchives('run: pnpm run export:source'), 'before the source is exported');
  assert.ok(foldStep < inArchives('run: pnpm run verify:packages --console'), 'before the archives are packed and verified');
  const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
  const at = text => { const index = workflow.indexOf(text); assert.ok(index > 0, `release.yml runs ${text}`); return index; };
  const built = at('uses: ./.github/actions/release-archives');
  assert.ok(at('run: node scripts/release-ci-gate.mjs') < built, 'after the tagged commit is known to have passed CI');
  assert.ok(built < at('- run: node scripts/release-preflight.mjs --tag "$RELEASE_TAG"'), 'the preflight reads the folded tree, and repacks this build');
});

test("a release is refused while a published package's own changelog still has entries under Unreleased; a held package's may keep them", () => fixture(async root => {
  assert.ok(releasePackages.includes('pi-browser'), 'pi-browser is published in this checkout');
  // This checkout holds no package: client is held in the checked tree.
  await holdInTree(root, 'client');
  const undated = '# Changelog\n\n## Unreleased\n\n- Not dated.\n';
  await writeFile(join(root, 'packages/pi-browser/CHANGELOG.md'), undated);
  await assert.rejects(preflight(root), /@parcha\/pi-browser's CHANGELOG\.md still has entries under Unreleased/);
  await writeFile(join(root, 'packages/pi-browser/CHANGELOG.md'), '# Changelog\n\n## Unreleased\n\n## 0.1.0-beta.1 (2026-01-02)\n\n- Dated.\n');
  assert.equal((await preflight(root)).status, 'passed');
  await writeFile(join(root, 'packages/client/CHANGELOG.md'), undated);
  assert.equal((await preflight(root)).status, 'passed', 'a held package is not published');
  // The fold and the guard agree: a tree the fold produced passes, one it was not run on does not.
  await writeFile(join(root, 'packages/pi-browser/CHANGELOG.md'), undated);
  await assert.rejects(preflight(root), /still has entries under Unreleased/);
  await fold(root, version, '2026-01-02');
  assert.equal((await preflight(root)).status, 'passed');
  assert.match(await readFile(join(root, 'packages/pi-browser/CHANGELOG.md'), 'utf8'), /## Unreleased\n\n## 0\.1\.0-beta\.1 \(2026-01-02\)\n\n- Not dated\.\n/);
}));

test("a release folded with a held package's fragment passes the preflight, and the held changelog stays undated under Unreleased", () => fixture(async root => {
  // This checkout holds no package: client is held in the checked tree.
  await holdInTree(root, 'client');
  await writeFile(join(root, 'packages/client/CHANGELOG.md'), '# Changelog\n\n## [Unreleased]\n\n- Held entry.\n');
  await writeFile(join(root, 'packages/pi-browser/CHANGELOG.md'), '# Changelog\n\n## Unreleased\n\n- Published entry.\n');
  await mkdir(join(root, 'changes'), { recursive: true });
  await writeFile(join(root, 'changes/held.md'), '---\npackages: @parcha/agentrun-client\nkind: feature\n---\nA held change.\n');
  await fold(root, version, '2026-01-02');
  const held = await readFile(join(root, 'packages/client/CHANGELOG.md'), 'utf8');
  assert.equal(held, '# Changelog\n\n## [Unreleased]\n\n- Held entry.\n- A held change. <!-- changes/held.md -->\n', 'the held changelog is not dated');
  assert.match(await readFile(join(root, 'packages/pi-browser/CHANGELOG.md'), 'utf8'), /## Unreleased\n\n## 0\.1\.0-beta\.1 \(2026-01-02\)\n\n- Published entry\./, 'a published one is');
  assert.equal((await preflight(root)).status, 'passed', 'entries left under a held package\'s Unreleased do not block the release');
}));


test('a package of the publish set not on npm yet stops the release before anything is published, naming it and the bootstrap step', async () => {
  await assert.rejects(checkPublished(['@parcha/agentrun-dsl', '@parcha/agentrun-import'], absent('@parcha/agentrun-import')), error =>
    error.message === '@parcha/agentrun-import is not on npm yet. Bootstrap it before releasing: publish a first version by hand and set up its trusted publisher (docs/releasing.md).');
});

test('every package not on npm yet is named in one error', async () => {
  await assert.rejects(checkPublished(['@parcha/agentrun-import', '@parcha/agentrun-dsl', '@parcha/agentrun-eve'], absent('@parcha/agentrun-import', '@parcha/agentrun-eve')), error =>
    error.message === '@parcha/agentrun-import and @parcha/agentrun-eve are not on npm yet. Bootstrap them before releasing: publish a first version of each by hand and set up its trusted publisher (docs/releasing.md).');
});

test('every package on npm passes the gate', async () => {
  const asked = [];
  await checkPublished(['@parcha/agentrun-dsl', '@parcha/agentrun-import'], async name => { asked.push(name); return '0.1.0-beta.1'; });
  assert.deepEqual(asked, ['@parcha/agentrun-dsl', '@parcha/agentrun-import']);
});

test('an npm failure that is not a 404 (network, auth) stops the release too: never taken for published', async () => {
  const offline = async name => { if (name === '@parcha/agentrun-import') throw npmFailure('npm error code ECONNRESET\nnpm error network aborted\n'); return '0.1.0-beta.1'; };
  await assert.rejects(checkPublished(['@parcha/agentrun-dsl', '@parcha/agentrun-import'], offline), error =>
    /npm could not say whether @parcha\/agentrun-import is published/.test(error.message) && /ECONNRESET/.test(error.message) && !/Bootstrap/.test(error.message));
  await assert.rejects(checkPublished(['@parcha/agentrun-dsl'], async () => { throw Object.assign(new Error('spawn npm ENOENT'), { code: 'ENOENT' }); }), /npm could not say whether @parcha\/agentrun-dsl is published/);
});

test('releasePreflight runs the gate over the tree\'s publish set: a held package is not asked for, a missing one stops it', () => fixture(async root => {
  const asked = [];
  await preflight(root, async name => { asked.push(name); return '0.1.0-beta.1'; });
  assert.deepEqual(asked, releasePackages.map(directory => releasePackageNames[directory]));
  await assert.rejects(preflight(root, absent('@parcha/agentrun-import')), /@parcha\/agentrun-import is not on npm yet\. Bootstrap it before releasing/);
}));
