#!/usr/bin/env node
// Registry reads and a clean install only. This script never publishes or calls a model.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ownVersionPackages, releasePackageNames, releasePackages } from './release-preflight.mjs';
import { buildOverrides, findDrift } from './pi-family-pins.mjs';
import { isMain } from './is-main.mjs';

const exec = promisify(execFile);

// npm can take well over five minutes to show a version it has just accepted (beta.10: about 5 minutes; beta.11: 16 minutes for the
// first package). A wait for registry visibility therefore gets a wall budget of 20 minutes, polled with a backoff of 5 s rising by half
// each time to 30 s, so a slow registry is asked a few dozen times, not every 5 s.
export const REGISTRY_WAIT_MS = 20 * 60_000;
export const registryBackoffMs = attempt => Math.min(30_000, Math.round(5000 * 1.5 ** attempt));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// 404 is registry lag only when the caller says the version must exist (`retryNotFound`); 429, 5xx and a failed request always are, and
// every other status is final. Without `retryNotFound` a request is tried six times; with it, until `budgetMs` of wall time is spent.
// `elapsed` counts the time spent in requests as well as in waits, and the waits an injected `wait` was asked for, so a test clock works.
export async function registryResponse(url, { fetchImpl = fetch, wait = sleep, now = Date.now, retryNotFound = false, timeoutMs = 10_000, budgetMs = REGISTRY_WAIT_MS } = {}) {
  const started = now();
  let waited = 0;
  for (let attempt = 0; ; attempt++) {
    const delay = registryBackoffMs(attempt);
    const exhausted = () => retryNotFound ? Math.max(waited, now() - started) + delay > budgetMs : attempt === 5;
    let response;
    try { response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) }); }
    catch (error) {
      if (exhausted()) throw error;
      await wait(delay); waited += delay;
      continue;
    }
    const transient = response.status === 429 || response.status >= 500 || (retryNotFound && response.status === 404);
    if (!transient || exhausted()) return response;
    await response.body?.cancel();
    await wait(delay); waited += delay;
  }
}

// `npm install` resolves versions from the abbreviated packument (the install Accept header), which the
// registry serves and caches separately from the per-version document checked above. Both packuments
// must list every release version before the one clean install runs.
export const PACKUMENT_ACCEPT = { full: 'application/json', abbreviated: 'application/vnd.npm.install-v1+json' };

export async function waitForRegistryVersions(registry, packages, { fetchImpl = fetch, wait = sleep, now = Date.now, timeoutMs = 10_000, budgetMs = REGISTRY_WAIT_MS } = {}) {
  // One probe per package and view, run together so a poll costs at most one request timeout. Anything
  // that can be registry lag (404, 429, 5xx, a failed request, an unreadable body) is retried; any other
  // HTTP status is permanent. The wall budget also bounds time spent in requests, not just in waits, and polls back off like `registryResponse`.
  const probe = async (pkg, view, accept) => {
    let response;
    try { response = await fetchImpl(`${registry}${encodeURIComponent(pkg.name)}`, { headers: { accept }, signal: AbortSignal.timeout(timeoutMs) }); }
    catch { return `${pkg.name}@${pkg.version} (${view}: request failed)`; }
    const transient = response.status === 404 || response.status === 429 || response.status >= 500;
    if (!response.ok && !transient) throw new Error(`Registry rejected the ${view} packument of ${pkg.name}: HTTP ${response.status}`);
    if (!response.ok) { await response.body?.cancel().catch(() => {}); return `${pkg.name}@${pkg.version} (${view}: HTTP ${response.status})`; }
    let packument;
    try { packument = await response.json(); }
    catch { return `${pkg.name}@${pkg.version} (${view}: unreadable body)`; }
    return packument?.versions && Object.hasOwn(packument.versions, pkg.version) ? null : `${pkg.name}@${pkg.version} (${view})`;
  };
  const started = now();
  let waited = 0;
  let missing = [];
  for (let attempt = 0; ; attempt++) {
    missing = (await Promise.all(packages.flatMap(pkg => Object.entries(PACKUMENT_ACCEPT).map(([view, accept]) => probe(pkg, view, accept))))).filter(Boolean);
    if (!missing.length) return { attempts: attempt + 1 };
    const delay = registryBackoffMs(attempt);
    if (Math.max(waited, now() - started) + delay > budgetMs) break;
    await wait(delay); waited += delay;
  }
  throw new Error(`Registry packuments never listed ${missing.join(', ')}`);
}

/** Waits until the registry lists, in both packuments, every release package that `selected`'s manifest names in its dependencies,
 *  peers or optional dependencies (the edges `releaseLayers` orders by), at the plan's version. The publish step runs it before each
 *  publish: npm accepts a package whose pins it does not list yet, and an install of it then fails with ETARGET. A package that pins
 *  no release package asks the registry nothing. Returns the packages it waited for. */
export async function waitForPins(root, selected, { fetchImpl = fetch, wait = sleep, now = Date.now, budgetMs = REGISTRY_WAIT_MS } = {}) {
  assert.ok(releasePackages.includes(selected), `--pins selects one release package, not ${selected}`);
  const plan = JSON.parse(await readFile(join(root, '.release/release-plan.json'), 'utf8'));
  assert.equal(plan.status, 'passed');
  assert.equal(plan.registry, 'https://registry.npmjs.org/');
  const { dependencies, peerDependencies, optionalDependencies } = JSON.parse(await readFile(join(root, 'packages', selected, 'package.json'), 'utf8'));
  const named = new Set(Object.keys({ ...dependencies, ...peerDependencies, ...optionalDependencies }));
  const pins = plan.packages.filter(pkg => pkg.directory !== selected && named.has(pkg.name));
  if (pins.length) await waitForRegistryVersions(plan.registry, pins, { fetchImpl, wait, now, budgetMs });
  return pins.map(pkg => `${pkg.name}@${pkg.version}`);
}

// The consumer has no lockfile of its own, so an @earendil-works package that another one depends on by range floats to the newest release
// (pi-coding-agent at 1.1.0 beside a pi-codemode at 1.2.0 that dropped an export it imports). Every such edge is pinned to the version the
// repository's lockfile holds, with the same overrides the package check's consumer gets, and the installed tree is checked against them.
export async function installRegistryConsumer(consumer, { requested, root, registry = 'https://registry.npmjs.org/', run = exec }) {
  const rootLock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8')).packages ?? {};
  const npmMajor = Number((await run('npm', ['--version'])).stdout.trim().split('.')[0]);
  const { overrides, held } = buildOverrides(rootLock, npmMajor);
  await writeFile(join(consumer, 'package.json'), JSON.stringify({ name: 'agentrun-registry-consumer', private: true, type: 'module', overrides }));
  // A caller's silenced npm (`npm run -s` sets npm_config_loglevel=silent) must not hide why the install refused: the flag wins.
  await run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--save-exact', '--loglevel=error', `--registry=${registry}`, ...requested], { cwd: consumer, timeout: 180_000, maxBuffer: 8 * 1024 * 1024 });
  const lock = JSON.parse(await readFile(join(consumer, 'package-lock.json'), 'utf8'));
  const drifted = findDrift(lock.packages, held);
  assert.deepEqual(drifted, [], `The registry consumer holds @earendil-works packages the repository does not hold, or at versions it does not hold: ${drifted.join(', ')}`);
  return lock;
}

// A canary from main, published under npm's `canary` dist-tag: <core>-canary.<run>.g<sha7>, one suffix on every package of the plan.
const CANARY = /^\d+\.\d+\.\d+(-canary\.\d+\.g[0-9a-f]{7,40})$/;

/** Verifies the registry holds the plan's exact bytes for `selected` (a release package's directory, or `all`); `all` then waits
 *  for both packuments of each and installs them in a clean consumer. `except` (with `all` only) names packages it leaves out of
 *  all of that, the ones the publish step held; the receipt says which. */
export async function verifyPublished(root, selected, { allowAbsent = false, canary = false, except = [], fetchImpl = fetch, wait, now, install = installRegistryConsumer } = {}) {
  assert.ok([...releasePackages, 'all'].includes(selected));
  assert.ok(!allowAbsent || selected !== 'all', 'Absence probes select exactly one package');
  assert.ok(selected === 'all' || except.length === 0, '--except leaves packages out of --package all only');
  assert.ok(except.every(directory => releasePackages.includes(directory)), `--except names release packages, not ${except.join(', ')}`);
  const receiptPath = join(root, `.release/published-${selected}.json`);
  await mkdir(join(root, '.release'), { recursive: true });
  const receipt = { status: 'running', startedAt: new Date().toISOString(), packages: [], cleanRegistryInstall: false, ...(except.length ? { except } : {}) };
  await writeFile(receiptPath, JSON.stringify(receipt, null, 2) + '\n');
  try {
    const plan = JSON.parse(await readFile(join(root, '.release/release-plan.json'), 'utf8'));
    assert.equal(plan.status, 'passed');
    assert.equal(plan.registry, 'https://registry.npmjs.org/');
    assert.deepEqual(plan.packages.map(pkg => pkg.directory), releasePackages);
    const suffixes = new Set();
    for (const pkg of plan.packages) {
      assert.equal(pkg.name, releasePackageNames[pkg.directory]);
      if (canary) {
        const match = CANARY.exec(pkg.version);
        assert.ok(match, `${pkg.name}@${pkg.version} is not a canary (x.y.z-canary.<run>.g<sha>)`);
        suffixes.add(match[1]);
        continue;
      }
      // A package on its own version line (@parcha/agentrun) carries a plain version; every other one the workspace's beta.
      const own = ownVersionPackages.includes(pkg.directory);
      assert.match(pkg.version, own ? /^\d+\.\d+\.\d+$/ : /^\d+\.\d+\.\d+-beta\.\d+$/, `${pkg.name}@${pkg.version} is not on its version line (${own ? 'x.y.z' : 'x.y.z-beta.N'})`);
    }
    assert.ok(suffixes.size <= 1, `a canary plan has one canary suffix on every package, not ${[...suffixes].join(', ')}`);
    const results = [];
    const installed = plan.packages.filter(pkg => !except.includes(pkg.directory));
    for (const pkg of selected === 'all' ? installed : plan.packages.filter(pkg => selected === pkg.directory)) {
      const metadataResponse = await registryResponse(`${plan.registry}${encodeURIComponent(pkg.name)}/${pkg.version}`, { fetchImpl, wait, now, retryNotFound: !allowAbsent });
      if (allowAbsent && metadataResponse.status === 404) {
        receipt.status = 'absent';
        receipt.tag = plan.tag;
        receipt.packages.push({ name: pkg.name, version: pkg.version, status: 'absent' });
        return receipt;
      }
      assert.ok(metadataResponse.ok, `Registry rejected ${pkg.name}: HTTP ${metadataResponse.status}`);
      const metadata = await metadataResponse.json();
      assert.equal(metadata.name, pkg.name);
      assert.equal(metadata.version, pkg.version);
      assert.equal(metadata.dist.integrity, pkg.integrity, 'Published integrity differs from verified bytes');
      const url = new URL(metadata.dist.tarball);
      assert.equal(url.origin, 'https://registry.npmjs.org');
      const response = await registryResponse(url, { fetchImpl, wait, now, retryNotFound: true, timeoutMs: 30_000 });
      assert.ok(response.ok, 'Published tarball download failed');
      const bytes = Buffer.from(await response.arrayBuffer());
      assert.equal(createHash('sha256').update(bytes).digest('hex'), pkg.sha256, 'Published tarball differs from verified archive');
      results.push({ name: pkg.name, version: pkg.version, sha256: pkg.sha256, status: 'matched' });
    }
    if (selected === 'all') {
      receipt.registryVisible = await waitForRegistryVersions(plan.registry, installed, { fetchImpl, wait, now });
      const consumer = await mkdtemp(join(tmpdir(), 'agentrun-registry-consumer-'));
      try {
        // The Pi packages are peers of @parcha/agentrun-serve (pi-ai, pi-durable, chord) and of pi-browser: a host supplies
        // them, so the consumer does, at the versions the repository's lockfile holds.
        const rootLock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'));
        const peers = ['@earendil-works/pi-coding-agent', '@earendil-works/pi-agent-core', '@earendil-works/pi-tui', '@earendil-works/pi-ai', '@earendil-works/pi-durable', '@earendil-works/chord', 'typebox'].map(name => { const version = rootLock.packages?.[`node_modules/${name}`]?.version; assert.ok(version, `the lockfile holds no ${name}`); return `${name}@${version}`; });
        const lock = await install(consumer, { requested: [...installed.map(pkg => `${pkg.name}@${pkg.version}`), ...peers], root, registry: plan.registry });
        for (const pkg of installed) assert.equal(lock.packages[`node_modules/${pkg.name}`].integrity, pkg.integrity, 'Installed archive integrity mismatch');
        await writeFile(join(consumer, 'deny-network.mjs'), `import net from 'node:net'; import http from 'node:http'; import https from 'node:https'; import {syncBuiltinESMExports} from 'node:module';
    const deny=()=>{throw new Error('Networking prohibited in registry smoke tests');};
    globalThis.fetch=deny;net.Socket.prototype.connect=deny;http.request=deny;http.get=deny;https.request=deny;https.get=deny;syncBuiltinESMExports();\n`);
        await writeFile(join(consumer, 'smoke.mjs'), `import assert from 'node:assert/strict';
    import {runTriageDemo} from '@parcha/agentrun-dsl/demo';
    import {createJevRunner} from '@parcha/agentrun-jev'; import {startServe} from '@parcha/agentrun-serve';
    assert.equal(typeof createJevRunner,'function');assert.equal(typeof startServe,'function');
    for(const scenario of ['billing','technical','ambiguous']){const {result}=await runTriageDemo(scenario);assert.equal(result.status,scenario==='ambiguous'?'escalated':'complete');}\n`);
        await exec(process.execPath, ['--import', './deny-network.mjs', 'smoke.mjs'], { cwd: consumer, timeout: 30_000, maxBuffer: 1024 * 1024 });
      } finally { await rm(consumer, { recursive: true, force: true }); }
    }
    Object.assign(receipt, { status: 'passed', tag: plan.tag, packages: results, cleanRegistryInstall: selected === 'all' });
    return receipt;
  } catch (error) {
    receipt.status = 'failed';
    receipt.error = error instanceof Error ? error.message : 'Registry verification failed';
    throw error;
  } finally {
    receipt.finishedAt = new Date().toISOString();
    await writeFile(receiptPath, JSON.stringify(receipt, null, 2) + '\n');
  }
}

/** The command's arguments (`argv` as process.argv): `--package <directory|all>`, then `--allow-absent` and `--canary` in any
 *  order, each at most once (--canary: the plan is a canary from main, not a release), or `--pins` alone (wait for the release
 *  packages one package pins; see waitForPins). With `all`, `--except "<directories>"` (space- or comma-separated, empty for
 *  none) leaves those packages out. Anything else throws the usage line. */
export function commandArgs(argv) {
  const usage = 'Usage: node scripts/verify-published.mjs --package dsl|jev|pi-browser|serve|all [--allow-absent] [--canary] [--except "<directories>"] | --package <one> --pins';
  let flags = argv.slice(4);
  let except = [];
  const exceptAt = flags.indexOf('--except');
  if (exceptAt !== -1) {
    assert.ok(argv[3] === 'all' && exceptAt + 1 < flags.length, usage);
    except = flags[exceptAt + 1].split(/[\s,]+/).filter(Boolean);
    assert.ok(except.every(directory => releasePackages.includes(directory)), usage);
    flags = flags.toSpliced(exceptAt, 2);
  }
  const pins = flags.length === 1 && flags[0] === '--pins' && argv[3] !== 'all';
  assert.ok(argv[2] === '--package' && argv.length >= 4 && (pins || (flags.every(flag => ['--allow-absent', '--canary'].includes(flag)) && new Set(flags).size === flags.length)), usage);
  return { selected: argv[3], allowAbsent: flags.includes('--allow-absent'), canary: flags.includes('--canary'), pins, except };
}

if (isMain(import.meta)) {
  const { selected, allowAbsent, canary, pins, except } = commandArgs(process.argv);
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  if (pins) {
    try {
      const listed = await waitForPins(root, selected);
      console.log(listed.length ? `Registry lists every release package ${selected} pins: ${listed.join(', ')}.` : `${selected} pins no release package.`);
    } catch (error) {
      console.error(error instanceof Error ? error.message : 'Registry wait for pins failed');
      process.exitCode = 1;
    }
  } else try {
    const result = await verifyPublished(root, selected, { allowAbsent, canary, except });
    if (result.status === 'absent') {
      console.log(`Registry confirms ${selected} is absent at the release version.`);
      process.exitCode = 3;
    } else console.log(`Published ${selected}: exact verified bytes${selected === 'all' ? ' and clean registry installation' : ''} passed${except.length ? `, without ${except.join(', ')}` : ''}.`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Registry verification failed');
    process.exitCode = 1;
  }
}
