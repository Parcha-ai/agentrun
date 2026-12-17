#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AUDIT_EXCEPTIONS, auditBlockers } from './audit-exceptions.mjs';
import { changelogPaths, fold, hasVersionSection, loadFragments, ownVersionPackages, previousRelease, sectionDate, unreleasedSection } from './changes.mjs';
import { isMain } from './is-main.mjs';
import { packDirectory } from './pack-packages.mjs';
import { npmTree } from './pnpm-lock.mjs';

const exec = promisify(execFile);
// The packages a release may publish, by directory, in dependency order (the order the release logs them in; it publishes them at once): dependencies first (dsl, then jev, which uses it), the
// packages after them that depend on none of them (pi-browser; import, the session readers behind serve's import; web, serve's web_search and web_fetch machinery; the computer protocol, computer, and the TypeScript client, client, depend on no package at all), serve (@parcha/agentrun-serve), which uses the packages before it,
// and agentrun (`npx @parcha/agentrun`, on its own version line), which depends on serve at its exact version, last. This list is the gate for a new package: a workspace package that is not private and not
// named here fails the preflight, so a package is never published (or half-released, on a missing trusted publisher) by accident.
export const releasePackageNames = { dsl: '@parcha/agentrun-dsl', jev: '@parcha/agentrun-jev', 'pi-browser': '@parcha/pi-browser', import: '@parcha/agentrun-import', web: '@parcha/agentrun-web', decisions: '@parcha/agentrun-decisions', computer: '@parcha/agentrun-computer', client: '@parcha/agentrun-client', wrapped: '@parcha/agentrun-wrapped', eve: '@parcha/agentrun-eve', 'workflow-ui': '@parcha/agentrun-workflow-ui', 'run-adapters': '@parcha/agentrun-kernel', 'run-adapters-claude-agent': '@parcha/agentrun-harness-claude', 'run-adapters-codex': '@parcha/agentrun-harness-codex', 'run-adapters-acp': '@parcha/agentrun-harness-acp', serve: '@parcha/agentrun-serve', agentrun: '@parcha/agentrun' };
export const listedPackages = Object.keys(releasePackageNames);
// The packages on a version line of their own (changes.mjs says why), checked and named at their manifest's version.
export { ownVersionPackages };
const releaseVersion = (directory, manifest, workspaceVersion) => (ownVersionPackages.includes(directory) ? manifest.version : workspaceVersion);
// The clean consumer's runtime smoke in verify-packages, one key per installed package it runs: verify-packages asserts its
// smoke against this set and the preflight requires a receipt that says exactly it, so the two cannot disagree.
export const runtimeSmokeChecks = { core: true, jev: true, browser: true, serve: true, decisions: true, adapters: true, computer: true, import: true, web: true, client: true, wrapped: true, eve: true, network: 'prohibited', workflowUi: { react18: true, react19: true } };
// A package whose own manifest says "private": true is held: it is built, tested, typechecked, verified and checked to be at the workspace
// version like every package, and it is never published. Lifting a hold removes that one flag; the publish set below follows it.
const here = dirname(fileURLToPath(import.meta.url));
const isHeld = directory => JSON.parse(readFileSync(join(here, '..', 'packages', directory, 'package.json'), 'utf8')).private === true;
export const heldPackages = listedPackages.filter(isHeld);
/** What a release publishes, in order: the listed packages that are not held. */
export const releasePackages = listedPackages.filter(directory => !heldPackages.includes(directory));
// Uploaded after the other release packages, and only once npm accepted every one of them (release.yml's publish job): serve pins them
// exactly and goes out as latest, so uploaded first it was latest with pins npm never got when the others were refused (beta.589, a
// Sigstore error). npm listed serve last in each release measured (beta.101, beta.102 and beta.104: 323 to 734 s after the upload),
// and the launcher waits for it; uploading it after the others adds their upload's seconds to that.
export const lastUploads = ['serve'];
/**
 * The packages whose NOTICE may carry third-party notices after the repository's, each with what it ships that they cover. A notice
 * belongs to the package that ships what it covers; every other package's NOTICE is the root NOTICE exactly. A new appendix is a
 * reviewed line here, never a copy into every package.
 */
export const noticeAppendices = {
  'pi-browser': "Stagehand's Chrome flags, facade and extension-worker rewrite, and code adapted from Browser Use Pi (MIT, each text in full)",
  computer: 'code from E2B envd, Kubernetes sandboxd and scrcpy (Apache-2.0)',
  wrapped: 'the bundled Geist fonts (SIL Open Font License 1.1)',
  'run-adapters': 'code from vercel-labs/durable-harness (Apache-2.0) and the o200k vocabulary (MIT)',
  'run-adapters-claude-agent': 'code from vercel-labs/durable-harness (Apache-2.0)',
  'run-adapters-codex': 'code from vercel-labs/durable-harness (Apache-2.0)',
  serve: "the console in dist/console (the packages it bundles, the eve icon) and pi-durable's storage port (MIT, its text in full)",
};
/**
 * Throws unless `text`, the NOTICE of the package in `directory`, is the root NOTICE (`root`) exactly or, for a package in
 * noticeAppendices, the root NOTICE, a blank line, and more. A truncated or edited root header is not a prefix that passes.
 */
export function checkNotice(directory, text, root) {
  const [packed, header] = [text.trim(), root.trim()];
  if (packed === header) return;
  assert.ok(packed.startsWith(`${header}\n\n`), `Missing or mismatched NOTICE in ${releasePackageNames[directory]}`);
  assert.ok(Object.hasOwn(noticeAppendices, directory), `${releasePackageNames[directory]}'s NOTICE appends notices after the root NOTICE, but it is not a package that ships what they cover (noticeAppendices in scripts/release-preflight.mjs): move them to the NOTICE of the package that ships it, or name this package there with what it ships`);
}
const repository = 'git+https://github.com/Parcha-ai/agentrun.git';
const digest = (bytes, algorithm = 'sha256') => createHash(algorithm).update(bytes).digest(algorithm === 'sha512' ? 'base64' : 'hex');
const json = async path => JSON.parse(await readFile(path, 'utf8'));
export function checkReleaseDispatch(tag, commit, environment) {
  assert.equal(environment.GITHUB_REF, `refs/tags/${tag}`, 'Dispatch the workflow on the requested release tag so provenance names the right ref');
  assert.equal(environment.GITHUB_SHA, commit, 'Dispatch SHA must equal the checked-out release commit so provenance names the right source');
}
async function command(file, args, cwd) {
  return (await exec(file, args, { cwd, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 })).stdout.trim();
}

/** `npm view <name> version` on the registry the release publishes to: what npm prints, or execFile's rejection (npm's exit
 *  status in `code`, its output in `stderr`). */
export const npmView = name => command('npm', ['view', name, 'version', '--registry=https://registry.npmjs.org/'], tmpdir());

/** npm's answer that a package is not in the registry at all (E404), as opposed to one it could not give. */
const notOnNpm = error => /\bE404\b|\b404 Not Found\b/.test(`${error?.stderr ?? ''}\n${error?.stdout ?? ''}`);
const listed = names => (names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

/** The gate for a package's first release: every package of the publish set exists on npm already, as a trusted publisher
 *  can only be set up on a package that exists (docs/releasing.md, "Prepare publication"). A release that reached a missing
 *  one would stop there, its earlier layers published. Fails closed: an npm failure that is not a 404 (network, auth) is
 *  never taken for published. `view` is npmView, or a test's. */
export async function checkPublished(names, view = npmView) {
  const missing = [];
  const failed = [];
  for (const name of names) {
    try {
      await view(name);
    } catch (error) {
      if (notOnNpm(error)) missing.push(name);
      else failed.push({ name, error });
    }
  }
  const problems = [];
  if (failed.length) {
    const why = failed.map(({ name, error }) => `${name}: ${String(error?.stderr || error?.message || error).trim().split('\n')[0]}`).join('; ');
    problems.push(`npm could not say whether ${listed(failed.map(({ name }) => name))} ${failed.length === 1 ? 'is' : 'are'} published (${why}); the release stops rather than take ${failed.length === 1 ? 'it' : 'them'} for published.`);
  }
  if (missing.length === 1) problems.push(`${missing[0]} is not on npm yet. Bootstrap it before releasing: publish a first version by hand and set up its trusted publisher (docs/releasing.md).`);
  else if (missing.length) problems.push(`${listed(missing)} are not on npm yet. Bootstrap them before releasing: publish a first version of each by hand and set up its trusted publisher (docs/releasing.md).`);
  if (problems.length) throw new Error(problems.join('\n'));
}

/** What `npx @parcha/agentrun` pins beside the server: each @earendil-works peer the server takes by a range rather than
 *  an exact version (pi-ai's is `*`, as Pi's package guidance asks: a package takes pi as a peer, the application chooses
 *  its version), at the version this repository's lockfile installs (`lock`: pnpm-lock.yaml's tree in npm's layout,
 *  npmTree). The command is that
 *  application. Unpinned, npm installs the newest release for the peer while the pi packages pin the tested one exactly,
 *  and nests a copy of that under each of them: five pi-ai copies, each with its own provider SDKs, and the server on a
 *  pi-ai it was never tested with. */
/** The pi packages `agentrun pi`'s TUI imports: the launcher depends on each, as a surface reaches no workspace package. */
export const LAUNCHER_TUI = ['@earendil-works/pi-coding-agent', '@earendil-works/pi-tui'];

export function launcherPins(serve, lock) {
  const pins = {};
  for (const [name, range] of Object.entries(serve.peerDependencies ?? {})) {
    if (!name.startsWith('@earendil-works/') || /^\d+\.\d+\.\d+$/.test(range)) continue;
    const version = lock?.[`node_modules/${name}`]?.version;
    assert.ok(version, `${name} is a peer of @parcha/agentrun-serve at ${range}, and pnpm-lock.yaml installs no ${name}: @parcha/agentrun pins it at the version the lockfile installs`);
    pins[name] = version;
  }
  // The pi packages `agentrun pi`'s TUI draws with (packages/agentrun/lib/pi-tui.mjs), where the server runs pi: at the
  // versions this repository installs, pi-coding-agent's the server's own exact one, so an install holds one copy of each.
  const running = serve.dependencies?.['@earendil-works/pi-coding-agent'];
  if (running !== undefined) for (const name of LAUNCHER_TUI) {
    const version = lock?.[`node_modules/${name}`]?.version;
    assert.ok(version, `${name} draws agentrun pi's TUI, and pnpm-lock.yaml installs no ${name}: @parcha/agentrun pins it at the version the lockfile installs`);
    assert.ok(name !== '@earendil-works/pi-coding-agent' || version === running, `@parcha/agentrun-serve depends on ${name} at ${running}, and pnpm-lock.yaml installs ${version}: the TUI and the server would hold two copies`);
    pins[name] = version;
  }
  return pins;
}

export function checkManifest(manifest, directory, version, license, workspaceVersion = version, launcher = {}) {
  assert.equal(manifest.name, releasePackageNames[directory], 'Unexpected package name');
  assert.equal(manifest.version, version, 'Package versions must match the workspace version');
  assert.equal(manifest.license, license, 'Every package must use the approved root license');
  assert.equal(manifest.private, undefined, 'Release packages must not be private');
  assert.deepEqual(manifest.repository, { type: 'git', url: repository, directory: `packages/${directory}` }, 'Public repository metadata is incomplete');
  assert.equal(manifest.homepage, 'https://agentrun.ai', 'Set the canonical public homepage');
  assert.deepEqual(manifest.bugs, { url: 'https://github.com/Parcha-ai/agentrun/issues' }, 'Set the public issue tracker');
  assert.equal(manifest.publishConfig?.access, 'public', 'Publication must explicitly be public');
  assert.equal(manifest.publishConfig?.tag, 'beta', 'This release workflow only publishes beta');
  if (manifest.publishConfig.registry !== undefined) assert.equal(manifest.publishConfig.registry, 'https://registry.npmjs.org/', 'Unexpected publication registry');
  if (directory === 'jev') assert.equal(manifest.dependencies?.['@parcha/agentrun-dsl'], version, 'Internal dependencies must use the exact release version');
  if (directory === 'eve') for (const dependency of ['@parcha/agentrun-client', '@parcha/agentrun-dsl']) {
    assert.equal(manifest.dependencies?.[dependency], version, `eve must pin ${dependency} to the exact release version`);
  }
  // `npx @parcha/agentrun` installs the server it was released with, at this release's exact version, the pi packages
  // the server takes by a range and those its pi TUI draws with, at the versions this repository installs (launcherPins):
  // nothing else.
  const pinned = Object.entries(launcher).map(([name, at]) => ` and on ${name} at ${at}`).join('');
  if (directory === 'agentrun') assert.deepEqual(manifest.dependencies, { '@parcha/agentrun-serve': workspaceVersion, ...launcher }, `@parcha/agentrun must depend on @parcha/agentrun-serve at the release version ${workspaceVersion}${pinned}, and on nothing else`);
}

// A high or critical advisory blocks publication unless a scoped, expiring exception in
// audit-exceptions.mjs accepts it, re-checked here against the raw report at publication time, with the versions the
// verification's consumer installed at the copies it names (the receipt's audit.installed). With `report` (the release
// workflow's AGENTRUN_AUDIT=report) the advisories are printed and block nothing; the report must still be there and be the
// receipt's. Answers the packages accepted and the ones that would block. `exceptions`: audit-exceptions.mjs's list
// (tests: a list of their own).
export async function checkReleaseAudit(root, counts, now = Date.now(), installed = {}, { report = false, exceptions = AUDIT_EXCEPTIONS } = {}) {
  if (!counts?.high && !counts?.critical) {
    assert.equal(counts?.high, 0, 'High dependency advisories block publication');
    assert.equal(counts?.critical, 0, 'Critical dependency advisories block publication');
    return { accepted: [], blocking: [] };
  }
  let audit;
  try { audit = await json(join(root, '.release/npm-audit.json')); }
  catch (error) { if (error.code === 'ENOENT') assert.fail('High dependency advisories block publication; .release/npm-audit.json is missing'); throw error; }
  assert.deepEqual(audit.metadata?.vulnerabilities, counts, 'The audit report differs from the verification receipt');
  const { accepted, blocking } = auditBlockers(audit, now, exceptions, installed);
  if (report) {
    if (blocking.length) console.log(`::warning::High or critical dependency advisories no exception accepts, reported and not blocking (AGENTRUN_AUDIT=report): ${blocking.map(entry => `${entry.package} (${entry.severity})`).join(', ')}; the release notes list them`);
    return { accepted, blocking };
  }
  assert.equal(accepted.length + blocking.length, counts.high + counts.critical, 'npm audit counts high or critical advisories it does not list');
  assert.ok(!blocking.some(entry => entry.severity === 'critical'), 'Critical dependency advisories block publication');
  assert.deepEqual(blocking, [], 'High dependency advisories block publication');
  return { accepted, blocking };
}

/**
 * Refuses a working tree that is not the tagged commit plus the release workflow's fold of `version` (node scripts/changes.mjs --fold):
 * the only changes are the fragments the tag carried, deleted, and changelogs, and every changelog is exactly what that fold writes,
 * recomputed here from the tag's own changelogs, manifests and fragments. The fragments a tag carries belong to pull requests that
 * merged after the release pull request's fold; their code is in the tag, so the archives' changelogs list them. Returns their names.
 */
export async function checkReleaseTree(root, tag, version) {
  const git = async args => (await exec('git', args, { cwd: root, timeout: 60_000, maxBuffer: 64 * 1024 * 1024 })).stdout;
  const ref = `refs/tags/${tag}`;
  const date = sectionDate(await readFile(join(root, 'CHANGELOG.md'), 'utf8'), version);
  assert.ok(date, `CHANGELOG.md has no dated section for ${version}`);
  const scratch = await mkdtemp(join(tmpdir(), 'agentrun-release-fold-'));
  try {
    // What the fold reads, as the tag has it: the changelogs, the package manifests (held or published), and changes/.
    const paths = (await git(['ls-tree', '-r', '--name-only', ref, '--', 'CHANGELOG.md', 'changes', 'packages'])).split('\n')
      .filter(path => path === 'CHANGELOG.md' || /^changes\/[^/]+$/.test(path) || /^packages\/[^/]+\/(?:package\.json|CHANGELOG\.md)$/.test(path));
    for (const path of paths) {
      await mkdir(dirname(join(scratch, path)), { recursive: true });
      await writeFile(join(scratch, path), await git(['show', `${ref}:${path}`]));
    }
    const carried = (await loadFragments(scratch)).map(fragment => fragment.file);
    await fold(scratch, version, date, { previous: await previousRelease(root, version) });
    const strays = (await git(['status', '--porcelain', '--untracked-files=all'])).split('\n').filter(Boolean).filter(line => {
      const [code, path] = [line.slice(0, 2).trim(), line.slice(3)];
      return !((code === 'D' && carried.includes(path.slice('changes/'.length)) && path.startsWith('changes/')) || (code === 'M' && paths.includes(path) && path.endsWith('CHANGELOG.md')));
    });
    assert.deepEqual(strays, [], 'Release source must be the tagged commit plus the changelog fold (node scripts/changes.mjs --fold); nothing else may differ');
    const text = path => readFile(path, 'utf8').catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    const differs = [];
    for (const path of await changelogPaths(root)) if (await text(join(root, path)) !== await text(join(scratch, path))) differs.push(path);
    assert.deepEqual(differs, [], `These changelogs are not the fold of ${tag}'s fragments into ${version}; run node scripts/changes.mjs --fold ${version} on the tag and change nothing else`);
    return carried;
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

/** `npmView` asks npm whether a package exists (default: the registry's own answer; a test hands in its own). `queueVerified` is the
 *  tag's tree when the archives in .release/ are the merge queue's of that tree, published as the queue verified them with no build
 *  here (scripts/release-prebuilt.mjs --trust): there is no build to repack, so the tree the queue cut must be this one and each
 *  archive's changelog the one this checkout folded. Every other check is the same. */
export async function releasePreflight(root, tag, { checkGit = true, npmView: view = npmView, queueVerified } = {}) {
  const workspace = await json(join(root, 'package.json'));
  assert.match(workspace.version, /^\d+\.\d+\.\d+-beta\.\d+$/, 'Only an explicit beta version can be released');
  assert.equal(tag, `v${workspace.version}`, 'Tag must match the exact workspace version');
  // The release workflow folds the changes/ fragments its tag carries into the changelogs first (node scripts/changes.mjs --fold <version>),
  // uncommitted, so the archives it verifies and publishes carry them.
  const unfolded = await loadFragments(root);
  assert.deepEqual(unfolded.map(fragment => fragment.file), [], 'Unfolded changelog fragments remain in changes/; run node scripts/changes.mjs --fold');
  assert.ok(hasVersionSection(await readFile(join(root, 'CHANGELOG.md'), 'utf8'), workspace.version), `CHANGELOG.md has no section for ${workspace.version}`);
  assert.ok(['MIT', 'Apache-2.0'].includes(workspace.license), 'Release requires an approved MIT or Apache-2.0 license; UNLICENSED is not publishable');
  const license = await readFile(join(root, 'LICENSE'), 'utf8');
  assert.ok(license.length > 900, 'Root LICENSE must contain the complete approved license');
  if (workspace.license === 'MIT') assert.match(license, /Permission is hereby granted, free of charge/);
  else { assert.match(license, /Apache License/); assert.match(license, /Version 2\.0, January 2004/); assert.ok(license.length > 9000, 'Apache license text is incomplete'); }
  let notice;
  try { notice = await readFile(join(root, 'NOTICE'), 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  let commit = null;
  if (checkGit) {
    commit = await command('git', ['rev-parse', 'HEAD'], root);
    assert.equal(await command('git', ['rev-parse', `refs/tags/${tag}^{commit}`], root), commit, 'Release tag must identify the checked-out source');
    await checkReleaseTree(root, tag, workspace.version);
    if (process.env.GITHUB_ACTIONS === 'true') checkReleaseDispatch(tag, commit, process.env);
  }
  if (queueVerified !== undefined) {
    let cut;
    try { cut = (await readFile(join(root, '.release/tree'), 'utf8')).trim(); }
    catch (error) { if (error.code === 'ENOENT') assert.fail('The merge queue\'s archives name no tree (.release/tree)'); throw error; }
    assert.equal(cut, queueVerified, `The merge queue cut the tree ${cut}, not this tag's ${queueVerified}`);
  }
  const receipt = await json(join(root, '.release/verification.json'));
  assert.equal(receipt.status, 'passed', 'Clean package verification must pass first');
  assert.deepEqual(receipt.runtimeSmoke, runtimeSmokeChecks, 'All installed package smoke checks are required');
  await checkReleaseAudit(root, receipt.audit?.vulnerabilities, Date.now(), receipt.audit?.installed, { report: process.env.AGENTRUN_AUDIT === 'report' });
  assert.equal(receipt.packages?.length, listedPackages.length, `Expected exactly ${listedPackages.length} verified packages`);
  // The gate for a new package: every workspace package that is not private is named in releasePackageNames.
  for (const directory of await readdir(join(root, 'packages'))) {
    const manifest = await json(join(root, 'packages', directory, 'package.json')).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (manifest && manifest.private !== true) assert.ok(listedPackages.includes(directory), `Workspace package ${directory} is neither private nor named in releasePackageNames (scripts/release-preflight.mjs); add it there, or mark it private, before a release`);
  }
  // Held and published are read from the tree being checked, not from the checkout this script runs in: a package is held when its manifest in
  // `root` says private. (The constants exported above are the same reading of this checkout, for the workflow.)
  const heldHere = [];
  for (const directory of listedPackages) if ((await json(join(root, 'packages', directory, 'package.json'))).private === true) heldHere.push(directory);
  const releaseHere = listedPackages.filter(directory => !heldHere.includes(directory));
  // A published package's own changelog has nothing left under Unreleased: the fold dates the entries into the version's section, so what
  // remains would ship undated with the package. A held package is not published, so its Unreleased may keep entries.
  for (const directory of releaseHere) {
    const log = await readFile(join(root, 'packages', directory, 'CHANGELOG.md'), 'utf8').catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (log !== null) assert.ok(!unreleasedSection(log).split('\n').slice(1).some(line => line.trim()), `${releasePackageNames[directory]}'s CHANGELOG.md still has entries under Unreleased; run node scripts/changes.mjs --fold`);
  }
  // Every package this release publishes is on npm already, before an archive is checked: a first publication and its
  // trusted publisher are set up by hand, and a release that reached a package without them would stop halfway through.
  await checkPublished(releaseHere.map(directory => releasePackageNames[directory]), view);
  // A held package is bumped with the workspace like the rest and skipped only at publication.
  for (const directory of heldHere) {
    const held = await json(join(root, 'packages', directory, 'package.json'));
    assert.equal(held.version, workspace.version, `Held package ${releasePackageNames[directory]} must be at the workspace version ${workspace.version}, found ${held.version}`);
  }
  // The pi packages the command pins beside the server: the server's ranged @earendil-works peers, at the lockfile's versions.
  const launcher = launcherPins(await json(join(root, 'packages', 'serve', 'package.json')), existsSync(join(root, 'pnpm-lock.yaml')) ? npmTree(root) : undefined);
  const temporary = await mkdtemp(join(tmpdir(), 'agentrun-release-preflight-'));
  const packages = [];
  try {
    for (const directory of releaseHere) {
      const manifest = await json(join(root, 'packages', directory, 'package.json'));
      checkManifest(manifest, directory, releaseVersion(directory, manifest, workspace.version), workspace.license, workspace.version, launcher);
      if (ownVersionPackages.includes(directory)) assert.match(manifest.version, /^\d+\.\d+\.\d+$/, `${manifest.name} is on its own version line, x.y.z; found ${manifest.version}`);
      const verified = receipt.packages.find(entry => entry.name === manifest.name);
      assert.ok(verified, `Missing verification receipt for ${manifest.name}`);
      assert.equal(verified.version, manifest.version);
      const filename = `${manifest.name.slice(1).replace('/', '-')}-${releaseVersion(directory, manifest, workspace.version)}.tgz`;
      assert.equal(verified.filename, filename, 'Unexpected verified archive filename');
      const archive = join(root, '.release/packages', filename);
      const bytes = await readFile(archive);
      assert.equal(digest(bytes), verified.sha256, 'Verified archive bytes changed');
      const packedManifest = JSON.parse(await command('tar', ['-xOf', archive, 'package/package.json'], root));
      assert.deepEqual(packedManifest, manifest, 'Packed metadata differs from the release source');
      assert.equal((await command('tar', ['-xOf', archive, 'package/LICENSE'], root)).trim(), license.trim(), `Missing or mismatched LICENSE in ${manifest.name}`);
      // A package in noticeAppendices may carry third-party notices after the repository's NOTICE, never instead of it; every other
      // package's packed NOTICE is the root NOTICE exactly.
      if (notice !== undefined) checkNotice(directory, await command('tar', ['-xOf', archive, 'package/NOTICE'], root), notice);
      if (queueVerified !== undefined) {
        // The queue packed these from this tree; the changelogs are the one part the fold writes on this runner.
        if ((await command('tar', ['-tzf', archive], root)).split('\n').includes('package/CHANGELOG.md')) {
          const folded = await readFile(join(root, 'packages', directory, 'CHANGELOG.md'), 'utf8').catch(error => { if (error.code === 'ENOENT') return null; throw error; });
          assert.equal(folded?.trim(), (await command('tar', ['-xOf', archive, 'package/CHANGELOG.md'], root)).trim(), `${manifest.name}'s packed CHANGELOG.md is not this checkout's folded one`);
        }
      } else {
        // Bind the checked source/build to the already verified bytes. Publish these exact archives, never a fresh pack.
        const repacked = await packDirectory(join(root, 'packages', directory), temporary);
        assert.equal(digest(await readFile(join(temporary, repacked.filename))), verified.sha256, 'Current package contents differ from the verified archive');
      }
      packages.push({ name: manifest.name, version: manifest.version, directory, filename, sha256: verified.sha256, integrity: `sha512-${digest(bytes, 'sha512')}` });
    }
  } finally { await rm(temporary, { recursive: true, force: true }); }
  return { status: 'passed', tag, commit, license: workspace.license, registry: 'https://registry.npmjs.org/', distTag: 'beta', ...(queueVerified !== undefined ? { queueVerified } : {}), packages };
}

if (isMain(import.meta)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const usage = 'Usage: node scripts/release-preflight.mjs --tag v0.1.0-beta.1 [--queue-verified]';
  assert.ok(process.argv.length === 4 || (process.argv.length === 5 && process.argv[4] === '--queue-verified'), usage);
  assert.equal(process.argv[2], '--tag', usage);
  const output = join(root, '.release/release-plan.json');
  await rm(output, { force: true });
  const queueVerified = process.argv[4] === '--queue-verified' ? await command('git', ['rev-parse', 'HEAD^{tree}'], root) : undefined;
  const result = await releasePreflight(root, process.argv[3], { queueVerified });
  await mkdir(join(root, '.release'), { recursive: true });
  await writeFile(output, JSON.stringify(result, null, 2) + '\n');
  console.log(`Release preflight passed for ${result.tag} at ${result.commit}. Exact archive hashes: .release/release-plan.json`);
}
