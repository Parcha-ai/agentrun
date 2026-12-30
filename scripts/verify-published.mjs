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
import { releasePins } from './release-pins.mjs';
import { npmTree } from './pnpm-lock.mjs';

const exec = promisify(execFile);

// npm can take well over five minutes to show a version it has just accepted (beta.10: about 5 minutes; beta.11: 16 minutes for the
// first package). A wait for registry visibility therefore gets a wall budget of 20 minutes.
export const REGISTRY_WAIT_MS = 20 * 60_000;
// Within it, a registry in trouble (429, 5xx, a failed request, a body it can't read) is asked again after a backoff of 5 s rising by
// half each time to 30 s, so it is asked a few dozen times, not every 5 s.
export const registryBackoffMs = attempt => Math.min(30_000, Math.round(5000 * 1.5 ** attempt));
// A registry that answers, but does not list the version yet (404, or a packument without it), is npm still processing the upload, and
// is asked every 5 s: these waits are the release's critical path, and with the backoff they ended 25 to 30 s after npm listed the last
// pin (beta.89 to beta.100) and up to 28 s after it served the tarball (beta.102). Each poll asks only for what is still missing.
export const LISTING_POLL_MS = 5000;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// 404 is registry lag only when the caller says the version must exist (`retryNotFound`), asked again every LISTING_POLL_MS; 429, 5xx
// and a failed request always are, with the backoff, and every other status is final. Without `retryNotFound` a request is tried six
// times; with it, until `budgetMs` of wall time is spent.
// `elapsed` counts the time spent in requests as well as in waits, and the waits an injected `wait` was asked for, so a test clock works.
export async function registryResponse(url, { fetchImpl = fetch, wait = sleep, now = Date.now, retryNotFound = false, timeoutMs = 10_000, budgetMs = REGISTRY_WAIT_MS } = {}) {
  const started = now();
  let waited = 0;
  let troubled = 0;
  for (let attempt = 0; ; attempt++) {
    const exhausted = delay => retryNotFound ? Math.max(waited, now() - started) + delay > budgetMs : attempt === 5;
    let response;
    try { response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) }); }
    catch (error) {
      const delay = registryBackoffMs(troubled++);
      if (exhausted(delay)) throw error;
      await wait(delay); waited += delay;
      continue;
    }
    const unlisted = retryNotFound && response.status === 404;
    const transient = response.status === 429 || response.status >= 500 || unlisted;
    const delay = unlisted ? LISTING_POLL_MS : registryBackoffMs(troubled++);
    if (!transient || exhausted(delay)) return response;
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
  // HTTP status is permanent. The wall budget also bounds time spent in requests, not just in waits. A packument once listed is not asked again.
  const probe = async (pkg, view, accept) => {
    let response;
    try { response = await fetchImpl(`${registry}${encodeURIComponent(pkg.name)}`, { headers: { accept }, signal: AbortSignal.timeout(timeoutMs) }); }
    catch { return { why: `${pkg.name}@${pkg.version} (${view}: request failed)`, trouble: true }; }
    const transient = response.status === 404 || response.status === 429 || response.status >= 500;
    if (!response.ok && !transient) throw new Error(`Registry rejected the ${view} packument of ${pkg.name}: HTTP ${response.status}`);
    if (!response.ok) { await response.body?.cancel().catch(() => {}); return { why: `${pkg.name}@${pkg.version} (${view}: HTTP ${response.status})`, trouble: response.status !== 404 }; }
    let packument;
    try { packument = await response.json(); }
    catch { return { why: `${pkg.name}@${pkg.version} (${view}: unreadable body)`, trouble: true }; }
    return packument?.versions && Object.hasOwn(packument.versions, pkg.version) ? null : { why: `${pkg.name}@${pkg.version} (${view})`, trouble: false };
  };
  const started = now();
  let waited = 0;
  let pending = packages.flatMap(pkg => Object.entries(PACKUMENT_ACCEPT).map(([view, accept]) => ({ pkg, view, accept })));
  let missing = [];
  let troubled = 0;
  for (let attempt = 0; ; attempt++) {
    const results = await Promise.all(pending.map(({ pkg, view, accept }) => probe(pkg, view, accept)));
    pending = pending.filter((_, index) => results[index]);
    missing = results.filter(Boolean);
    if (!missing.length) return { attempts: attempt + 1 };
    const delay = missing.some(each => each.trouble) ? registryBackoffMs(troubled++) : LISTING_POLL_MS;
    if (Math.max(waited, now() - started) + delay > budgetMs) break;
    await wait(delay); waited += delay;
  }
  throw new Error(`Registry packuments never listed ${missing.map(each => each.why).join(', ')}`);
}

/** Waits until the registry lists, in both packuments, every release package an install of `selected` needs at the plan's version:
 *  the ones its manifest names in its dependencies, peers or optional dependencies (the edges `releaseLayers` orders by), the ones
 *  their manifests name, and so on. The publish step runs it before the launcher's publish: npm accepts a package whose pins it does
 *  not list yet, and an install of it then fails with ETARGET, at any depth (the launcher pins serve, which pins dsl, the kernel and
 *  the rest). It is one wait for all of them at once. A package that pins no release package asks the registry nothing. With `self`,
 *  `selected` is waited for too, in the same wait: the launcher, uploaded under a holding tag beside the others, becomes latest only
 *  once npm lists it as well as what it pins. Then it waits until npm serves each one's tarball, the bytes the plan verified
 *  (waitForTarballs): listed is not yet installable. Returns the packages it waited for, in the plan's order. */
export async function waitForPins(root, selected, { self = false, fetchImpl = fetch, wait = sleep, now = Date.now, budgetMs = REGISTRY_WAIT_MS } = {}) {
  assert.ok(releasePackages.includes(selected), `--pins selects one release package, not ${selected}`);
  const plan = JSON.parse(await readFile(join(root, '.release/release-plan.json'), 'utf8'));
  assert.equal(plan.status, 'passed');
  assert.equal(plan.registry, 'https://registry.npmjs.org/');
  const needed = new Set((await releasePins(root, selected)).map(pkg => pkg.directory));
  if (self) needed.add(selected);
  const pins = plan.packages.filter(pkg => needed.has(pkg.directory));
  const started = now();
  if (pins.length) await waitForRegistryVersions(plan.registry, pins, { fetchImpl, wait, now, budgetMs });
  if (pins.length) await waitForTarballs(plan.registry, pins, { fetchImpl, wait, now, budgetMs: Math.max(0, budgetMs - (now() - started)) });
  return pins.map(pkg => `${pkg.name}@${pkg.version}`);
}

/** Waits until npm serves each package's tarball, and checks that it is the archive the plan verified. A version both packuments
 *  list can still answer 404 for its tarball: beta.151's launcher moved to latest at 13:33:12Z, once npm listed every pin, and an
 *  install of it at 13:33:18Z failed with E404 on pi-browser's tarball, 26 s after npm listed pi-browser. Each package's version
 *  document names its tarball; a 404 for either is npm still processing, asked again every LISTING_POLL_MS, and a registry in trouble
 *  is asked with the backoff (a body that breaks off included), all within one wall budget. The packages are asked one after another: npm serves them in its own
 *  time, so a tarball served while an earlier one was waited for answers at once. */
export async function waitForTarballs(registry, packages, { fetchImpl = fetch, wait = sleep, now = Date.now, budgetMs = REGISTRY_WAIT_MS } = {}) {
  const started = now();
  const left = () => Math.max(0, budgetMs - (now() - started));
  for (const pkg of packages) {
    const spec = `${pkg.name}@${pkg.version}`;
    const document = await servedBody(`${registry}${encodeURIComponent(pkg.name)}/${pkg.version}`, `the version document of ${spec}`, response => response.json(), { fetchImpl, wait, now, timeoutMs: 10_000, budgetMs: left() });
    assert.ok(document.response.ok, `Registry never served the version document of ${spec}: HTTP ${document.response.status}`);
    const url = new URL(document.body.dist.tarball);
    assert.equal(url.origin, new URL(registry).origin, `${spec}'s tarball is not on the registry: ${url}`);
    const tarball = await servedBody(url, `the tarball of ${spec}`, async response => Buffer.from(await response.arrayBuffer()), { fetchImpl, wait, now, timeoutMs: 30_000, budgetMs: left() });
    assert.ok(tarball.response.ok, `Registry never served the tarball of ${spec}: HTTP ${tarball.response.status}`);
    assert.equal(createHash('sha256').update(tarball.body).digest('hex'), pkg.sha256, `The tarball npm serves for ${spec} differs from the verified archive`);
  }
}

// A 200 whose body breaks off (the connection dropped, or the request's timeout ran out mid-download) is a registry in trouble like a
// 5xx: asked again with the backoff, within the same budget. What the body says is the caller's to check, and a wrong one fails at once.
async function servedBody(url, what, read, { fetchImpl, wait, now, timeoutMs, budgetMs }) {
  const started = now();
  let waited = 0;
  const left = () => budgetMs - Math.max(waited, now() - started);
  for (let troubled = 0; ; troubled++) {
    const response = await registryResponse(url, { fetchImpl, wait, now, retryNotFound: true, timeoutMs, budgetMs: Math.max(0, left()) });
    if (!response.ok) return { response };
    try { return { response, body: await read(response) }; }
    catch (error) {
      const delay = registryBackoffMs(troubled);
      if (delay > left()) throw new Error(`Registry's body of ${what} broke off: ${error.message}`, { cause: error });
      await wait(delay); waited += delay;
    }
  }
}

// npm lists a version before it serves its tarball, and a package we name by range takes the newest one listed: an install that npm refuses
// with a 404 for one of the registry's tarballs is made again every UNSERVED_POLL_MS, for UNSERVED_WAIT_MS at most, the installs' own time in it. Any other refusal is final.
export const UNSERVED_POLL_MS = 15_000;
export const UNSERVED_WAIT_MS = 5 * 60_000;
const unservedTarball = (error, registry) => String(error?.stderr ?? '').split('\n').map(line => /\b404\b.* GET (\S+\.tgz)(?:\s|$)/.exec(line)?.[1]).find(url => url?.startsWith(registry));

// The consumer has no lockfile of its own, so an @earendil-works package that another one depends on by range floats to the newest release
// (pi-coding-agent at 1.1.0 beside a pi-codemode at 1.2.0 that dropped an export it imports). Every such edge is pinned to the version the
// repository's lockfile holds, with the same overrides the package check's consumer gets, and the installed tree is checked against them.
export async function installRegistryConsumer(consumer, { requested, root, registry = 'https://registry.npmjs.org/', run = exec, wait = sleep, now = Date.now }) {
  const rootLock = npmTree(root);
  const npmMajor = Number((await run('npm', ['--version'])).stdout.trim().split('.')[0]);
  const { overrides, held } = buildOverrides(rootLock, npmMajor);
  await writeFile(join(consumer, 'package.json'), JSON.stringify({ name: 'agentrun-registry-consumer', private: true, type: 'module', overrides }));
  // A caller's silenced npm (`npm run -s` sets npm_config_loglevel=silent) must not hide why the install refused: the flag wins.
  const started = now();
  for (let waited = 0; ; waited += UNSERVED_POLL_MS) {
    try {
      await run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--save-exact', '--loglevel=error', `--registry=${registry}`, ...requested], { cwd: consumer, timeout: 180_000, maxBuffer: 8 * 1024 * 1024 });
      break;
    } catch (error) {
      const tarball = unservedTarball(error, registry);
      if (!tarball || Math.max(waited, now() - started) + UNSERVED_POLL_MS > UNSERVED_WAIT_MS) throw error;
      console.error(`npm lists ${tarball} and does not serve it yet: the install is made again in ${UNSERVED_POLL_MS / 1000} s.`);
      await wait(UNSERVED_POLL_MS);
    }
  }
  const lock = JSON.parse(await readFile(join(consumer, 'package-lock.json'), 'utf8'));
  const drifted = findDrift(lock.packages, held);
  assert.deepEqual(drifted, [], `The registry consumer holds @earendil-works packages the repository does not hold, or at versions it does not hold: ${drifted.join(', ')}`);
  return lock;
}

/** The workflow views take react and react-dom 18 or 19 as peers, and chord, which the server packages' consumer installs as their
 *  peer, takes React 19.3.0 exactly as an optional peer of its own: npm can't resolve both in one install, so the views get a
 *  registry consumer of their own, with the DSL and the React the repository's lockfile holds (verify-packages keeps them apart
 *  the same way). `packages`: the plan's; `rootLock`: npmTree(root). */
export const BROWSER_PACKAGES = ['workflow-ui'];
export function registryConsumers(packages, rootLock) {
  const together = packages.filter(pkg => !BROWSER_PACKAGES.includes(pkg.directory));
  const dsl = packages.find(pkg => pkg.directory === 'dsl');
  const views = packages.filter(pkg => BROWSER_PACKAGES.includes(pkg.directory)).map(pkg => {
    const react = rootLock['node_modules/react']?.version;
    const reactDom = rootLock['node_modules/react-dom']?.version;
    assert.ok(react && reactDom, `pnpm-lock.yaml installs no react and react-dom for ${pkg.name}'s registry consumer`);
    return { name: pkg.name, installed: [pkg, dsl], requested: [`${pkg.name}@${pkg.version}`, `${dsl.name}@${dsl.version}`, `react@${react}`, `react-dom@${reactDom}`] };
  });
  return { together, views };
}

export async function verifyPublished(root, selected, { allowAbsent = false, fetchImpl = fetch, wait, now } = {}) {
  assert.ok([...releasePackages, 'all'].includes(selected));
  assert.ok(!allowAbsent || selected !== 'all', 'Absence probes select exactly one package');
  const receiptPath = join(root, `.release/published-${selected}.json`);
  await mkdir(join(root, '.release'), { recursive: true });
  const receipt = { status: 'running', startedAt: new Date().toISOString(), packages: [], cleanRegistryInstall: false };
  await writeFile(receiptPath, JSON.stringify(receipt, null, 2) + '\n');
  try {
    const plan = JSON.parse(await readFile(join(root, '.release/release-plan.json'), 'utf8'));
    assert.equal(plan.status, 'passed');
    assert.equal(plan.registry, 'https://registry.npmjs.org/');
    assert.deepEqual(plan.packages.map(pkg => pkg.directory), releasePackages);
    for (const pkg of plan.packages) {
      assert.equal(pkg.name, releasePackageNames[pkg.directory]);
      // A package on its own version line (@parcha/agentrun) carries a plain version; every other one the workspace's beta.
      const own = ownVersionPackages.includes(pkg.directory);
      assert.match(pkg.version, own ? /^\d+\.\d+\.\d+$/ : /^\d+\.\d+\.\d+-beta\.\d+$/, `${pkg.name}@${pkg.version} is not on its version line (${own ? 'x.y.z' : 'x.y.z-beta.N'})`);
    }
    const results = [];
    for (const pkg of plan.packages.filter(pkg => selected === 'all' || selected === pkg.directory)) {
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
      receipt.registryVisible = await waitForRegistryVersions(plan.registry, plan.packages, { fetchImpl, wait, now });
      const consumer = await mkdtemp(join(tmpdir(), 'agentrun-registry-consumer-'));
      try {
        // The Pi packages are peers of @parcha/agentrun-serve (pi-ai, pi-durable, chord) and of pi-browser: a host supplies
        // them, so the consumer does, at the versions the repository's lockfile holds.
        const rootLock = npmTree(root);
        const { together, views } = registryConsumers(plan.packages, rootLock);
        const peers = ['@earendil-works/pi-coding-agent', '@earendil-works/pi-agent-core', '@earendil-works/pi-tui', '@earendil-works/pi-ai', '@earendil-works/pi-durable', '@earendil-works/chord', 'typebox'].map(name => { const version = rootLock[`node_modules/${name}`]?.version; assert.ok(version, `the lockfile holds no ${name}`); return `${name}@${version}`; });
        const lock = await installRegistryConsumer(consumer, { requested: [...together.map(pkg => `${pkg.name}@${pkg.version}`), ...peers], root, registry: plan.registry, wait, now });
        for (const pkg of together) assert.equal(lock.packages[`node_modules/${pkg.name}`].integrity, pkg.integrity, 'Installed archive integrity mismatch');
        await writeFile(join(consumer, 'deny-network.mjs'), `import net from 'node:net'; import http from 'node:http'; import https from 'node:https'; import {syncBuiltinESMExports} from 'node:module';
    const deny=()=>{throw new Error('Networking prohibited in registry smoke tests');};
    globalThis.fetch=deny;net.Socket.prototype.connect=deny;http.request=deny;http.get=deny;https.request=deny;https.get=deny;syncBuiltinESMExports();\n`);
        await writeFile(join(consumer, 'smoke.mjs'), `import assert from 'node:assert/strict';
    import {runTriageDemo} from '@parcha/agentrun-dsl/demo';
    import {createJevRunner} from '@parcha/agentrun-jev'; import {startServe} from '@parcha/agentrun-serve';
    assert.equal(typeof createJevRunner,'function');assert.equal(typeof startServe,'function');
    for(const scenario of ['billing','technical','ambiguous']){const {result}=await runTriageDemo(scenario);assert.equal(result.status,scenario==='ambiguous'?'escalated':'complete');}\n`);
        await exec(process.execPath, ['--import', './deny-network.mjs', 'smoke.mjs'], { cwd: consumer, timeout: 30_000, maxBuffer: 1024 * 1024 });
        for (const view of views) {
          const viewsConsumer = await mkdtemp(join(tmpdir(), 'agentrun-registry-views-'));
          try {
            const viewsLock = await installRegistryConsumer(viewsConsumer, { requested: view.requested, root, registry: plan.registry, wait, now });
            for (const pkg of view.installed) assert.equal(viewsLock.packages[`node_modules/${pkg.name}`].integrity, pkg.integrity, `Installed archive integrity mismatch beside ${view.name}`);
            await writeFile(join(viewsConsumer, 'smoke.mjs'), `import assert from 'node:assert/strict'; const views = await import('${view.name}');
    assert.equal(typeof views.WorkflowGraph, 'function'); assert.equal(typeof views.RunGraphView, 'function');\n`);
            await exec(process.execPath, ['smoke.mjs'], { cwd: viewsConsumer, timeout: 30_000, maxBuffer: 1024 * 1024 });
          } finally { await rm(viewsConsumer, { recursive: true, force: true }); }
        }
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

/** Accept a single package or `all`, optionally with `--allow-absent`. For pin verification, accept one package and
 *  `--pins`, optionally with `--self` to include that package. */
export function commandArgs(argv) {
  const usage = 'Usage: node scripts/verify-published.mjs --package dsl|jev|pi-browser|serve|all [--allow-absent] | --package <one> --pins [--self]';
  const flags = argv.slice(4);
  const pins = flags[0] === '--pins' && (flags.length === 1 || (flags.length === 2 && flags[1] === '--self')) && argv[3] !== 'all';
  assert.ok(argv[2] === '--package' && argv.length >= 4 && (pins || flags.length === 0 || (flags.length === 1 && flags[0] === '--allow-absent')), usage);
  return { selected: argv[3], allowAbsent: flags.includes('--allow-absent'), pins, self: pins && flags.includes('--self') };
}

/** A failed check's words for the run's own page: npm's error lines when an install failed (its last line only names a log file),
 *  else the first line. No address is in it. */
export function errorNote(words) {
  const lines = String(words).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const npm = lines.filter(line => /^npm (?:error|ERR!) (?:code|notarget|peer|[45]\d\d|E[A-Z]+) +\S/.test(line)).slice(0, 3);
  const said = (npm.length ? npm.join('; ') : lines[0] ?? 'no words').replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[address]').slice(0, 300);
  return `::error::${said.replaceAll('%', '%25')}`;
}

/** Ends the program red with `error`'s words, and at GitHub with its note. */
function failed(error, otherwise) {
  const words = error instanceof Error ? error.message : otherwise;
  console.error(words);
  if (process.env.GITHUB_ACTIONS === 'true') console.error(errorNote(words));
  process.exitCode = 1;
}

if (isMain(import.meta)) {
  const { selected, allowAbsent, pins, self } = commandArgs(process.argv);
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  if (pins) {
    try {
      const listed = await waitForPins(root, selected, { self });
      console.log(listed.length ? `Registry lists, and serves the verified tarball of, every release package ${selected} ${self ? 'needs, itself included' : 'pins'}: ${listed.join(', ')}.` : `${selected} pins no release package.`);
    } catch (error) {
      failed(error, 'Registry wait for pins failed');
    }
  } else try {
    const result = await verifyPublished(root, selected, { allowAbsent });
    if (result.status === 'absent') {
      console.log(`Registry confirms ${selected} is absent at the release version.`);
      process.exitCode = 3;
    } else console.log(`Published ${selected}: exact verified bytes${selected === 'all' ? ' and clean registry installation' : ''} passed.`);
  } catch (error) {
    failed(error, 'Registry verification failed');
  }
}
