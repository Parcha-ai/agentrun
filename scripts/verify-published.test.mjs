import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyPublished, waitForPins, waitForRegistryVersions, registryBackoffMs, installRegistryConsumer, PACKUMENT_ACCEPT, commandArgs } from './verify-published.mjs';
import { ownVersionPackages, releasePackageNames, releasePackages } from './release-preflight.mjs';

const exec = promisify(execFile);
const bytes = Buffer.from('verified package fixture bytes');
const version = '0.1.0-beta.1';
const packages = releasePackages.map(directory => ({ directory, name: releasePackageNames[directory], version: ownVersionPackages.includes(directory) ? '0.3.0' : version,
  sha256: createHash('sha256').update(bytes).digest('hex'), integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}` }));
const dsl = packages.find(pkg => pkg.directory === 'dsl');
const metadata = { name: dsl.name, version, dist: { integrity: dsl.integrity, tarball: 'https://registry.npmjs.org/example.tgz' } };
const wait = async () => {};
async function fixture(fn) {
  const root = await mkdtemp(join(tmpdir(), 'agentrun-published-test-'));
  try {
    await mkdir(join(root, '.release'));
    await writeFile(join(root, '.release/release-plan.json'), JSON.stringify({ status: 'passed', tag: `v${version}`, registry: 'https://registry.npmjs.org/', packages }));
    await writeFile(join(root, '.release/published-dsl.json'), JSON.stringify({ status: 'passed', stale: true }));
    await fn(root, async () => JSON.parse(await readFile(join(root, '.release/published-dsl.json'), 'utf8')));
  } finally { await rm(root, { recursive: true, force: true }); }
}
const found = async url => String(url).endsWith('.tgz') ? new Response(bytes) : Response.json(metadata);

test('partial release can resume only when the existing version matches exact verified bytes', () => fixture(async (root, receipt) => {
  const result = await verifyPublished(root, 'dsl', { allowAbsent: true, fetchImpl: found, wait });
  assert.equal(result.status, 'passed');
  assert.equal(result.packages[0].sha256, dsl.sha256);
  assert.equal((await receipt()).stale, undefined);
}));
test('only an authoritative 404 marks a version absent', () => fixture(async (root, receipt) => {
  let calls = 0;
  const result = await verifyPublished(root, 'dsl', { allowAbsent: true, fetchImpl: async () => { calls++; return new Response(null, { status: 404 }); }, wait });
  assert.equal(result.status, 'absent');
  assert.equal(calls, 1);
  assert.equal((await receipt()).status, 'absent');
}));
test('mismatched published bytes cannot skip or permit a publish', () => fixture(async (root, receipt) => {
  await assert.rejects(verifyPublished(root, 'dsl', { allowAbsent: true, wait,
    fetchImpl: async url => String(url).endsWith('.tgz') ? new Response('changed bytes') : Response.json(metadata),
  }), /differs from verified archive/);
  assert.equal((await receipt()).status, 'failed');
}));
test('transient metadata failure retries boundedly and cannot become absence', () => fixture(async (root, receipt) => {
  let calls = 0;
  await assert.rejects(verifyPublished(root, 'dsl', { allowAbsent: true, wait,
    fetchImpl: async () => { calls++; return new Response(null, { status: 503 }); },
  }), /HTTP 503/);
  assert.equal(calls, 6);
  assert.equal((await receipt()).status, 'failed');
  calls = 0;
  const recovered = await verifyPublished(root, 'dsl', { allowAbsent: true, wait,
    fetchImpl: async url => ++calls === 1 ? new Response(null, { status: 429 }) : found(url),
  });
  assert.equal(recovered.status, 'passed');
  assert.equal(calls, 3);
}));
test('permanent registry errors fail once and clear an old success receipt', () => fixture(async (root, receipt) => {
  let calls = 0;
  await assert.rejects(verifyPublished(root, 'dsl', { allowAbsent: true, wait,
    fetchImpl: async () => { calls++; return new Response(null, { status: 403 }); },
  }), /HTTP 403/);
  assert.equal(calls, 1);
  assert.equal((await receipt()).status, 'failed');
}));
test('a package on its own version line carries a plain version and every other the workspace beta; a plan that mixes them up is refused', () => fixture(async root => {
  const own = packages.find(pkg => pkg.directory === 'agentrun');
  const ownMetadata = { name: own.name, version: own.version, dist: { integrity: own.integrity, tarball: 'https://registry.npmjs.org/example.tgz' } };
  const result = await verifyPublished(root, 'agentrun', { allowAbsent: true, wait, fetchImpl: async url => String(url).endsWith('.tgz') ? new Response(bytes) : Response.json(ownMetadata) });
  assert.deepEqual(result.packages.map(pkg => [pkg.name, pkg.version, pkg.status]), [['@parcha/agentrun', '0.3.0', 'matched']]);
  const plan = { status: 'passed', tag: `v${version}`, registry: 'https://registry.npmjs.org/' };
  const refuse = async swapped => {
    await writeFile(join(root, '.release/release-plan.json'), JSON.stringify({ ...plan, packages: packages.map(pkg => swapped[pkg.directory] ? { ...pkg, version: swapped[pkg.directory] } : pkg) }));
    await assert.rejects(verifyPublished(root, 'dsl', { allowAbsent: true, wait, fetchImpl: async () => { throw new Error('must not fetch'); } }), /is not on its version line/);
  };
  await refuse({ agentrun: version });
  await refuse({ dsl: '0.3.0' });
}));
// A canary from main (npm's `canary` dist-tag): every package carries <core>-canary.<run>.g<sha7>, one suffix for the whole plan.
test('a canary plan is verified only under canary, every package on one canary suffix; a release plan under canary is refused', () => fixture(async root => {
  const suffix = '-canary.7.g6b98062';
  const canary = packages.map(pkg => ({ ...pkg, version: (ownVersionPackages.includes(pkg.directory) ? '0.3.1' : '0.1.0') + suffix }));
  const plan = { status: 'passed', tag: 'canary', registry: 'https://registry.npmjs.org/' };
  const write = list => writeFile(join(root, '.release/release-plan.json'), JSON.stringify({ ...plan, packages: list }));
  const none = async () => { throw new Error('must not fetch'); };
  await write(canary);
  const own = canary.find(pkg => pkg.directory === 'dsl');
  const ownMetadata = { name: own.name, version: own.version, dist: { integrity: own.integrity, tarball: 'https://registry.npmjs.org/example.tgz' } };
  const result = await verifyPublished(root, 'dsl', { canary: true, allowAbsent: true, wait, fetchImpl: async url => String(url).endsWith('.tgz') ? new Response(bytes) : Response.json(ownMetadata) });
  assert.deepEqual(result.packages.map(pkg => [pkg.name, pkg.version, pkg.status]), [['@parcha/agentrun-dsl', '0.1.0-canary.7.g6b98062', 'matched']]);
  // Without canary, the same plan is not on the release's version lines.
  await assert.rejects(verifyPublished(root, 'dsl', { allowAbsent: true, wait, fetchImpl: none }), /is not on its version line/);
  // Under canary: a release plan, two suffixes in one plan, and a suffix without the commit are refused.
  await write(packages);
  await assert.rejects(verifyPublished(root, 'dsl', { canary: true, allowAbsent: true, wait, fetchImpl: none }), /is not a canary/);
  await write(canary.map(pkg => pkg.directory === 'agentrun' ? { ...pkg, version: '0.3.1-canary.8.g6b98062' } : pkg));
  await assert.rejects(verifyPublished(root, 'dsl', { canary: true, allowAbsent: true, wait, fetchImpl: none }), /one canary suffix/);
  await write(canary.map(pkg => ({ ...pkg, version: pkg.version.replace(/\.g[0-9a-f]+$/, '') })));
  await assert.rejects(verifyPublished(root, 'dsl', { canary: true, allowAbsent: true, wait, fetchImpl: none }), /is not a canary/);
}));
test('the command\'s arguments: --canary and --allow-absent after --package, alone or both in either order, each reach its mode; --pins alone', () => {
  const args = list => commandArgs(['node', 'scripts/verify-published.mjs', ...list]);
  assert.deepEqual(args(['--package', 'dsl']), { selected: 'dsl', allowAbsent: false, canary: false, pins: false, except: [] });
  assert.deepEqual(args(['--package', 'all', '--canary']), { selected: 'all', allowAbsent: false, canary: true, pins: false, except: [] });
  assert.deepEqual(args(['--package', 'dsl', '--allow-absent']), { selected: 'dsl', allowAbsent: true, canary: false, pins: false, except: [] });
  assert.deepEqual(args(['--package', 'dsl', '--allow-absent', '--canary']), { selected: 'dsl', allowAbsent: true, canary: true, pins: false, except: [] });
  assert.deepEqual(args(['--package', 'dsl', '--canary', '--allow-absent']), { selected: 'dsl', allowAbsent: true, canary: true, pins: false, except: [] });
  assert.deepEqual(args(['--package', 'agentrun', '--pins']), { selected: 'agentrun', allowAbsent: false, canary: false, pins: true, except: [] });
  for (const bad of [['--package', 'dsl', '--canary', '--bogus'], ['--package', 'dsl', '--bogus'], ['--canary', '--package', 'dsl'], ['--package', 'dsl', '--canary', '--canary'], ['--package'],
    ['--package', 'all', '--pins'], ['--package', 'serve', '--pins', '--allow-absent'], ['--package', 'serve', '--canary', '--pins'], ['--package', 'serve', '--pins', '--pins']]) {
    assert.throws(() => args(bad), /Usage: node scripts\/verify-published\.mjs/, bad.join(' '));
  }
});
// The publish job's fresh install leaves out what its publish step held (the step's `held` output: space-separated directories,
// empty when nothing was held), since those are not on the registry yet.
test('--except, after --package all only, names the packages the fresh install leaves out; an empty list leaves out none', () => {
  const args = list => commandArgs(['node', 'scripts/verify-published.mjs', ...list]);
  assert.deepEqual(args(['--package', 'all', '--except', 'agentrun']), { selected: 'all', allowAbsent: false, canary: false, pins: false, except: ['agentrun'] });
  assert.deepEqual(args(['--package', 'all', '--except', 'agentrun pi-browser']).except, ['agentrun', 'pi-browser']);
  assert.deepEqual(args(['--package', 'all', '--except', '']).except, [], 'nothing held');
  assert.deepEqual(args(['--package', 'all', '--canary', '--except', 'agentrun']), { selected: 'all', allowAbsent: false, canary: true, pins: false, except: ['agentrun'] });
  for (const bad of [['--package', 'dsl', '--except', 'agentrun'], ['--package', 'all', '--except'], ['--package', 'all', '--except', 'nope'],
    ['--package', 'all', '--except', 'agentrun', '--except', 'serve'], ['--package', 'agentrun', '--pins', '--except', '']]) {
    assert.throws(() => args(bad), /Usage: node scripts\/verify-published\.mjs/, bad.join(' '));
  }
});

test('the fresh install of all but the excluded packages never asks the registry for them, installs the rest, and says what it left out', () => fixture(async root => {
  const asked = [];
  let requested;
  const stop = new Error('install reached');
  const base = name => `${registry}${encodeURIComponent(name)}`;
  const fetchImpl = async url => {
    asked.push(String(url));
    if (String(url).endsWith('.tgz')) return new Response(bytes);
    const pkg = packages.find(pkg => [base(pkg.name), `${base(pkg.name)}/${pkg.version}`].includes(String(url)));
    if (String(url) === base(pkg.name)) return packument(pkg, true);
    return Response.json({ name: pkg.name, version: pkg.version, dist: { integrity: pkg.integrity, tarball: 'https://registry.npmjs.org/example.tgz' } });
  };
  const install = async (consumer, options) => { requested = options.requested; throw stop; };
  // The consumer supplies serve's Pi peers at the lockfile's versions.
  const peers = ['@earendil-works/pi-coding-agent', '@earendil-works/pi-agent-core', '@earendil-works/pi-tui', '@earendil-works/pi-ai', '@earendil-works/pi-durable', '@earendil-works/chord', 'typebox'];
  await writeFile(join(root, 'package-lock.json'), JSON.stringify({ packages: Object.fromEntries(peers.map(name => [`node_modules/${name}`, { version: '1.0.0' }])) }));
  await assert.rejects(verifyPublished(root, 'all', { except: ['agentrun'], fetchImpl, wait, install }), stop);
  const launcher = releasePackageNames.agentrun;
  assert.ok(!asked.some(url => url === base(launcher) || url.startsWith(`${base(launcher)}/`)), 'neither its bytes nor its packuments are read');
  for (const pkg of packages.filter(pkg => pkg.directory !== 'agentrun')) {
    assert.ok(asked.includes(`${base(pkg.name)}/${pkg.version}`), `${pkg.name}'s bytes are checked`);
    assert.ok(asked.includes(base(pkg.name)), `${pkg.name}'s packuments are waited for`);
    assert.ok(requested.includes(`${pkg.name}@${pkg.version}`), `${pkg.name} is installed`);
  }
  assert.ok(!requested.some(spec => spec.startsWith(`${launcher}@`)), 'it is not installed');
  // Each by its exact version, never by a dist-tag: a package launcher-after-hosted published under `superseded`, because npm's
  // latest was already newer, is checked and installed as one published under latest is.
  assert.ok(requested.every(spec => /^@?[^@]+@\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(spec)), requested.join(' '));
  const receipt = JSON.parse(await readFile(join(root, '.release/published-all.json'), 'utf8'));
  assert.deepEqual(receipt.except, ['agentrun'], 'the receipt says what was left out');
  await assert.rejects(verifyPublished(root, 'dsl', { except: ['agentrun'], fetchImpl, wait, install }), /--except/);
}));

test('the command refuses bad arguments at its usage line, before any registry read', async () => {
  const run = args => exec(process.execPath, ['scripts/verify-published.mjs', ...args], { cwd: new URL('..', import.meta.url) }).then(() => '', error => String(error.stderr));
  for (const bad of [['--package', 'dsl', '--canary', '--bogus'], ['--canary', '--package', 'dsl']]) {
    assert.match(await run(bad), /Usage: node scripts\/verify-published\.mjs/, bad.join(' '));
  }
});
test('invalid release plans also replace prior successful verification evidence', () => fixture(async (root, receipt) => {
  await writeFile(join(root, '.release/release-plan.json'), '{}');
  await assert.rejects(verifyPublished(root, 'dsl', { fetchImpl: async () => { throw new Error('must not fetch'); }, wait }));
  assert.equal((await receipt()).status, 'failed');
}));

// The beta.11 run: npm showed the first package 16 minutes after it accepted it (published 16:35:56Z, visible 16:52:12Z), and the old
// wait, 61 tries 5 s apart, gave up at about 5 minutes with "Registry rejected @parcha/agentrun-dsl: HTTP 404". Beta.10 took about 5.
test('a version npm shows only 16 minutes after publishing is still verified', () => fixture(async (root, receipt) => {
  let metadataCalls = 0, tarballCalls = 0, waited = 0;
  const result = await verifyPublished(root, 'dsl', {
    now: () => waited,
    wait: async ms => { waited += ms; },
    fetchImpl: async url => {
      if (String(url).endsWith('.tgz')) return ++tarballCalls <= 7 ? new Response(null, { status: 404 }) : new Response(bytes);
      metadataCalls++;
      return waited < 976_000 ? new Response(null, { status: 404 }) : Response.json(metadata);
    },
  });
  assert.equal(result.status, 'passed');
  assert.ok(waited >= 976_000, `waited only ${waited} ms`);
  assert.ok(metadataCalls > 30 && metadataCalls < 60, `${metadataCalls} metadata requests for 16 minutes: backed off, not every 5 s`);
  assert.equal((await receipt()).packages[0].status, 'matched');
}));

test('the wait backs off from 5 s to 30 s', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 40].map(registryBackoffMs), [5000, 7500, 11250, 16875, 25313, 30000, 30000, 30000]);
});

test('a published version that never becomes visible fails after 20 minutes of backed-off retries', () => fixture(async (root, receipt) => {
  let calls = 0, waited = 0;
  const delays = [];
  await assert.rejects(verifyPublished(root, 'dsl', {
    wait: async ms => { waited += ms; delays.push(ms); },
    fetchImpl: async () => { calls++; return new Response(null, { status: 404 }); },
  }), /HTTP 404/);
  assert.equal(calls, delays.length + 1);
  assert.deepEqual(delays.slice(0, 6), [5000, 7500, 11250, 16875, 25313, 30000]);
  assert.ok(delays.slice(5).every(ms => ms === 30_000));
  assert.ok(waited <= 20 * 60_000 && waited > 20 * 60_000 - 30_000, `waited ${waited} ms`);
  assert.ok(calls < 60, `${calls} requests in 20 minutes`);
  assert.equal((await receipt()).status, 'failed');
}));

test('post-publish authentication and integrity failures are not propagation delays', () => fixture(async (root, receipt) => {
  for (const response of [new Response(null, { status: 403 }), Response.json({ ...metadata, dist: { ...metadata.dist, integrity: 'wrong' } })]) {
    let calls = 0;
    await assert.rejects(verifyPublished(root, 'dsl', {
      wait: async () => { assert.fail('permanent failures must not wait'); },
      fetchImpl: async () => { calls++; return response; },
    }), /HTTP 403|integrity differs/);
    assert.equal(calls, 1);
    assert.equal((await receipt()).status, 'failed');
  }
}));

// The beta.4 run: every per-version document was visible, but `npm install` read an abbreviated
// packument that did not yet list pi, and failed with ETARGET a second after pi's check passed.
const registry = 'https://registry.npmjs.org/';
const packument = (pkg, listed) => Response.json({ name: pkg.name, versions: listed ? { [pkg.version]: {} } : {} });
const pkgFor = url => packages.find(pkg => String(url) === `${registry}${encodeURIComponent(pkg.name)}`);

test('the install waits until both packuments of every package list the release version', async () => {
  let polls = 0, waited = 0;
  const seen = new Set();
  const result = await waitForRegistryVersions(registry, packages, {
    now: () => waited,
    wait: async ms => { waited += ms; polls++; },
    fetchImpl: async (url, init) => {
      const pkg = pkgFor(url);
      assert.ok(pkg, `unexpected URL ${url}`);
      seen.add(init.headers.accept);
      // The full packument lists serve at once; the abbreviated one the installer reads lags 16 minutes, as npm did for beta.11's dsl.
      const lagging = pkg.directory === 'serve' && init.headers.accept === PACKUMENT_ACCEPT.abbreviated && waited < 976_000;
      return packument(pkg, !lagging);
    },
  });
  assert.equal(result.attempts, polls + 1);
  assert.ok(waited >= 976_000 && waited < 976_000 + 30_000, `waited ${waited} ms`);
  assert.deepEqual([...seen].sort(), Object.values(PACKUMENT_ACCEPT).sort());
});

test('a packument that never lists the version fails after the 20 minute budget and names what is missing', async () => {
  let waited = 0, calls = 0;
  await assert.rejects(waitForRegistryVersions(registry, packages, {
    wait: async ms => { waited += ms; },
    fetchImpl: async (url, init) => { calls++; const pkg = pkgFor(url); return pkg.directory === 'jev' && init.headers.accept === PACKUMENT_ACCEPT.full ? new Response(null, { status: 404 }) : packument(pkg, pkg.directory !== 'serve'); },
  }), /never listed @parcha\/agentrun-jev@0\.1\.0-beta\.1 \(full: HTTP 404\), @parcha\/agentrun-serve@0\.1\.0-beta\.1 \(full\), @parcha\/agentrun-serve@0\.1\.0-beta\.1 \(abbreviated\)/);
  assert.ok(waited <= 20 * 60_000 && waited > 20 * 60_000 - 30_000, `waited ${waited} ms`);
  const polls = calls / (2 * packages.length);
  assert.ok(Number.isInteger(polls) && polls > 30 && polls < 60, `${polls} polls in 20 minutes`);
});

test('packument authentication errors fail at once; network errors and 5xx are waited out', async () => {
  await assert.rejects(waitForRegistryVersions(registry, packages, {
    wait: async () => { assert.fail('a permanent failure must not wait'); },
    fetchImpl: async () => new Response(null, { status: 403 }),
  }), new RegExp(`full packument of ${packages[0].name}: HTTP 403`));
  let calls = 0;
  const result = await waitForRegistryVersions(registry, packages, {
    wait: async () => {},
    fetchImpl: async url => { calls++; if (calls === 1) throw new Error('socket hang up'); if (calls === 2) return new Response(null, { status: 503 }); return packument(pkgFor(url), true); },
  });
  assert.deepEqual(result, { attempts: 2 });
});

test('an unreadable packument body is lag, not failure', async () => {
  let calls = 0;
  const result = await waitForRegistryVersions(registry, packages, {
    wait: async () => {},
    fetchImpl: async url => ++calls === 1 ? new Response('{"versions": {"0.1.0-bet', { headers: { 'content-type': 'application/json' } }) : packument(pkgFor(url), true),
  });
  assert.deepEqual(result, { attempts: 2 });
});

test('slow requests cannot stretch the wait past its wall budget', async () => {
  let clock = 0, polls = 0;
  await assert.rejects(waitForRegistryVersions(registry, packages, {
    now: () => clock,
    wait: async ms => { clock += ms; },
    // Every probe of a poll runs together and times out after 10 s: one poll costs 10 s, not 60 s.
    fetchImpl: async () => { if (++polls % (2 * packages.length) === 1) clock += 10_000; throw new Error('timeout'); },
  }), /never listed .*request failed/);
  assert.ok(clock <= 20 * 60_000 + 10_000, `waited ${clock} ms`);
  const polled = polls / (2 * packages.length);
  assert.ok(polled > 20 && polled < 60, `${polled} polls`);
});

// A registry of two families: pi-coding-agent 1.1.0 imports an export of pi-codemode that pi-codemode 1.2.0 dropped, and its range ^1.1.0 reaches 1.2.0.
const FAMILY = '@earendil-works/';
async function familyRegistry(work) {
  const tarballs = new Map();
  const versions = {};
  const add = async (name, version, files, dependencies = {}) => {
    const source = join(work, `src-${name.replace('/', '-')}-${version}`);
    await mkdir(join(source, 'package'), { recursive: true });
    await writeFile(join(source, 'package/package.json'), JSON.stringify({ name, version, type: 'module', dependencies, exports: { '.': './index.js', ...(files['declarations.js'] ? { './declarations': './declarations.js' } : {}) } }));
    for (const [file, text] of Object.entries(files)) await writeFile(join(source, 'package', file), text);
    const archive = join(work, `${name.replace('/', '-')}-${version}.tgz`);
    await exec('tar', ['-czf', archive, '-C', source, 'package']);
    const data = await readFile(archive);
    tarballs.set(`${name.replace('/', '-')}-${version}.tgz`, data);
    (versions[name] ??= {})[version] = { name, version, dependencies, dist: { integrity: `sha512-${createHash('sha512').update(data).digest('base64')}`, shasum: createHash('sha1').update(data).digest('hex'), tarball: `${base}/tarballs/${name.replace('/', '-')}-${version}.tgz` } };
  };
  let base = '';
  const server = createServer((request, response) => {
    const path = decodeURIComponent(new URL(request.url, 'http://registry.test').pathname);
    if (path.startsWith('/tarballs/') && tarballs.has(path.slice('/tarballs/'.length))) return response.end(tarballs.get(path.slice('/tarballs/'.length)));
    const name = path.slice(1);
    if (!versions[name]) { response.statusCode = 404; return response.end('{}'); }
    const newest = Object.keys(versions[name]).sort().at(-1);
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ name, 'dist-tags': { latest: newest }, versions: versions[name] }));
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  base = `http://${'127.0.0.1'}:${server.address().port}`;
  await add(`${FAMILY}pi-codemode`, '1.1.0', { 'index.js': 'export {};\n', 'declarations.js': "export const MCP_TYPESCRIPT_PREAMBLE = 'preamble';\n" });
  await add(`${FAMILY}pi-codemode`, '1.2.0', { 'index.js': 'export {};\n', 'declarations.js': "export const MCP_DECLARATIONS = 'declarations';\n" });
  await add(`${FAMILY}pi-coding-agent`, '1.1.0', { 'index.js': "import { MCP_TYPESCRIPT_PREAMBLE } from '@earendil-works/pi-codemode/declarations';\nexport const preamble = MCP_TYPESCRIPT_PREAMBLE;\n" }, { [`${FAMILY}pi-codemode`]: '^1.1.0' });
  return { registry: `${base}/`, close: () => new Promise(done => server.close(done)) };
}
const familyLock = { [`node_modules/${FAMILY}pi-coding-agent`]: { version: '1.1.0', dependencies: { [`${FAMILY}pi-codemode`]: '^1.1.0' } }, [`node_modules/${FAMILY}pi-codemode`]: { version: '1.1.0' } };
async function inRegistryFixture(fn, extraEnv = {}) {
  const work = await mkdtemp(join(tmpdir(), 'agentrun-family-registry-'));
  const registry = await familyRegistry(work);
  try {
    const root = join(work, 'root'); const consumer = join(work, 'consumer');
    await mkdir(root); await mkdir(consumer);
    await writeFile(join(root, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: familyLock }));
    const env = { ...process.env, npm_config_cache: join(work, 'cache'), npm_config_userconfig: join(work, 'npmrc'), npm_config_update_notifier: 'false' };
    Object.assign(env, extraEnv);
    await fn({ root, consumer, registry: registry.registry, run: (command, args, options) => exec(command, args, { ...options, env }), load: () => exec(process.execPath, ['-e', "import('@earendil-works/pi-coding-agent').then(m => console.log(m.preamble))"], { cwd: consumer, env }) });
  } finally { await registry.close(); await rm(work, { recursive: true, force: true }); }
}

// The consumer's refusal, or what npm did instead: its own error (code, signal, message, stderr), or that the install succeeded,
// and the pi-codemode the consumer resolved. A red under load then names its cause.
async function rejectsWithNpmError(install, consumer, pattern) {
  let error;
  try { await install; } catch (caught) { error = caught; }
  if (error && pattern.test(String(error.message))) return;
  let resolved;
  try { resolved = JSON.parse(await readFile(join(consumer, `node_modules/${FAMILY}pi-codemode/package.json`), 'utf8')).version; } catch { resolved = 'none'; }
  assert.fail([
    `expected npm to refuse the pins with ${pattern}`,
    ...(error
      ? [`npm's error: code ${error.code ?? 'none'}, signal ${error.signal ?? 'none'}${error.killed ? ', killed' : ''}`, `message: ${error.message}`, `stderr: ${error.stderr ?? ''}`]
      : ['the install succeeded']),
    `the consumer's resolved pi-codemode: ${resolved}`,
  ].join('\n'));
}
test('a refusal other than the one expected names npm\'s error, or that the install succeeded, and the pi-codemode it resolved', async () => {
  const consumer = await mkdtemp(join(tmpdir(), 'agentrun-npm-error-'));
  try {
    const failed = Object.assign(new Error('Command failed: npm install'), { code: 1, signal: null, stderr: 'npm error code E500' });
    await assert.rejects(rejectsWithNpmError(Promise.reject(failed), consumer, /ETARGET/), error =>
      /code 1, signal none/.test(error.message) && /stderr: npm error code E500/.test(error.message) && /resolved pi-codemode: none/.test(error.message));
    await mkdir(join(consumer, `node_modules/${FAMILY}pi-codemode`), { recursive: true });
    await writeFile(join(consumer, `node_modules/${FAMILY}pi-codemode/package.json`), JSON.stringify({ version: '1.2.0' }));
    await assert.rejects(rejectsWithNpmError(Promise.resolve(), consumer, /ETARGET/), error =>
      /the install succeeded/.test(error.message) && /resolved pi-codemode: 1\.2\.0/.test(error.message));
    await rejectsWithNpmError(Promise.reject(new Error('npm error code ETARGET')), consumer, /ETARGET/);
  } finally { await rm(consumer, { recursive: true, force: true }); }
});

test('the control: a consumer with no pins lands on the codemode that dropped the export, and the coding agent dies on import', () => inRegistryFixture(async ({ consumer, registry, run, load }) => {
  await writeFile(join(consumer, 'package.json'), JSON.stringify({ name: 'control', private: true, type: 'module' }));
  await run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--save-exact', `--registry=${registry}`, `${FAMILY}pi-coding-agent@1.1.0`], { cwd: consumer });
  assert.equal(JSON.parse(await readFile(join(consumer, 'node_modules/@earendil-works/pi-codemode/package.json'), 'utf8')).version, '1.2.0');
  await assert.rejects(load(), /MCP_TYPESCRIPT_PREAMBLE/);
}));
test('the registry consumer pins a family edge to the version the repository lockfile holds, so the coding agent imports', () => inRegistryFixture(async ({ root, consumer, registry, run, load }) => {
  const lock = await installRegistryConsumer(consumer, { requested: [`${FAMILY}pi-coding-agent@1.1.0`], root, registry, run });
  assert.equal(lock.packages[`node_modules/${FAMILY}pi-codemode`].version, '1.1.0');
  assert.equal((await load()).stdout.trim(), 'preamble');
}));
test('the registry consumer fails when the pins cannot be met', () => inRegistryFixture(async ({ root, consumer, registry, run }) => {
  await writeFile(join(root, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { ...familyLock, [`node_modules/${FAMILY}pi-codemode`]: { version: '1.0.9' } } }));
  await rejectsWithNpmError(installRegistryConsumer(consumer, { requested: [`${FAMILY}pi-coding-agent@1.1.0`], root, registry, run }), consumer, /ETARGET|No matching version/);
}));
// `npm run -s` hands its children npm_config_loglevel=silent, which empties npm's stderr: the refusal must still say why.
test('the registry consumer\'s refusal names npm\'s reason when the caller silenced npm', () => inRegistryFixture(async ({ root, consumer, registry, run }) => {
  await writeFile(join(root, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { ...familyLock, [`node_modules/${FAMILY}pi-codemode`]: { version: '1.0.9' } } }));
  await rejectsWithNpmError(installRegistryConsumer(consumer, { requested: [`${FAMILY}pi-coding-agent@1.1.0`], root, registry, run }), consumer, /ETARGET|No matching version/);
}, { npm_config_loglevel: 'silent' }));
test('the installed tree is checked against the lockfile: an install that succeeds on a version the lockfile does not hold fails', () => inRegistryFixture(async ({ root, consumer, registry, run }) => {
  // The install is honest, then the consumer's lockfile is rewritten as if npm had resolved the edge to the newer minor.
  const drifting = async (command, args, options) => {
    const done = await run(command, args, options);
    if (command === 'npm' && args[0] === 'install') {
      const path = join(consumer, 'package-lock.json');
      const lock = JSON.parse(await readFile(path, 'utf8'));
      lock.packages[`node_modules/${FAMILY}pi-codemode`].version = '1.2.0';
      await writeFile(path, JSON.stringify(lock));
    }
    return done;
  };
  await assert.rejects(installRegistryConsumer(consumer, { requested: [`${FAMILY}pi-coding-agent@1.1.0`], root, registry, run: drifting }), /does not hold|the repository does not hold/);
  await installRegistryConsumer(consumer, { requested: [`${FAMILY}pi-coding-agent@1.1.0`], root, registry, run });
}));

// beta.68: npm listed @parcha/agentrun 0.4.36 at 17:12:08Z and the @parcha/agentrun-serve it pins exactly at 17:16:07Z, so
// `npm i @parcha/agentrun` failed with ETARGET for four minutes. The publish step waits for a package's pins before it publishes it.
const manifest = async (root, directory, fields) => {
  await mkdir(join(root, 'packages', directory), { recursive: true });
  await writeFile(join(root, 'packages', directory, 'package.json'), JSON.stringify({ name: releasePackageNames[directory], ...fields }));
};
const serve = packages.find(pkg => pkg.directory === 'serve');

test('--pins waits until both packuments list every release package the package pins, and only those', () => fixture(async root => {
  await manifest(root, 'agentrun', { dependencies: { [serve.name]: serve.version, '@earendil-works/pi-ai': '1.5.2' } });
  let waited = 0;
  const asked = new Set();
  const listed = await waitForPins(root, 'agentrun', {
    now: () => waited,
    wait: async ms => { waited += ms; },
    fetchImpl: async (url, init) => {
      asked.add(String(url));
      // serve's abbreviated packument, the one an install reads, lists it four minutes late.
      return packument(serve, !(init.headers.accept === PACKUMENT_ACCEPT.abbreviated && waited < 240_000));
    },
  });
  assert.deepEqual(listed, [`${serve.name}@${serve.version}`]);
  assert.deepEqual([...asked], [`${registry}${encodeURIComponent(serve.name)}`], 'serve alone: pi-ai is not a release package');
  assert.ok(waited >= 240_000 && waited < 240_000 + 30_000, `waited ${waited} ms`);
}));

test('--pins asks the registry nothing for a package that pins no release package', () => fixture(async root => {
  await manifest(root, 'dsl', { dependencies: { yaml: '2.8.0' } });
  assert.deepEqual(await waitForPins(root, 'dsl', { wait, fetchImpl: async url => assert.fail(`asked ${url}`) }), []);
}));

test('--pins fails, naming the pin, when the registry never lists it within the budget', () => fixture(async root => {
  await manifest(root, 'agentrun', { dependencies: { [serve.name]: serve.version } });
  let waited = 0;
  await assert.rejects(waitForPins(root, 'agentrun', { now: () => waited, wait: async ms => { waited += ms; }, fetchImpl: async () => new Response(null, { status: 404 }) }),
    /never listed @parcha\/agentrun-serve@0\.1\.0-beta\.1 \(full: HTTP 404\)/);
  assert.ok(waited <= 20 * 60_000, `waited ${waited} ms`);
  await assert.rejects(waitForPins(root, 'all', { wait }), /--pins selects one release package/);
}));

test('--pins counts a release package named as a peer or an optional dependency, as releaseLayers does', () => fixture(async root => {
  const kernel = packages.find(pkg => pkg.directory === 'run-adapters');
  await manifest(root, 'run-adapters-codex', { peerDependencies: { [kernel.name]: kernel.version }, optionalDependencies: { [serve.name]: serve.version } });
  const asked = new Set();
  const listed = await waitForPins(root, 'run-adapters-codex', { wait, fetchImpl: async url => { asked.add(String(url)); return packument(packages.find(pkg => String(url).endsWith(encodeURIComponent(pkg.name))), true); } });
  assert.deepEqual(listed.sort(), [`${kernel.name}@${kernel.version}`, `${serve.name}@${serve.version}`].sort());
  assert.equal(asked.size, 2);
}));
