import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyPublished, waitForPins, waitForRegistryVersions, registryBackoffMs, installRegistryConsumer, registryConsumers, LISTING_POLL_MS, UNSERVED_POLL_MS, UNSERVED_WAIT_MS, PACKUMENT_ACCEPT, commandArgs, errorNote } from './verify-published.mjs';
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
test('the release verifier rejects a legacy canary plan before reading the registry', () => fixture(async root => {
  const canary = packages.map(pkg => ({ ...pkg, version: (ownVersionPackages.includes(pkg.directory) ? '0.3.1' : '0.1.0') + '-canary.7.g6b98062' }));
  const plan = { status: 'passed', tag: 'canary', registry: 'https://registry.npmjs.org/', packages: canary };
  await writeFile(join(root, '.release/release-plan.json'), JSON.stringify(plan));
  const fetchImpl = async () => assert.fail('must not read the registry for a rejected release plan');
  await assert.rejects(verifyPublished(root, 'dsl', { allowAbsent: true, wait, fetchImpl }), /is not on its version line/);
}));
test('the command accepts --allow-absent after --package and --self only with --pins', () => {
  const args = list => commandArgs(['node', 'scripts/verify-published.mjs', ...list]);
  assert.deepEqual(args(['--package', 'dsl']), { selected: 'dsl', allowAbsent: false, pins: false, self: false });
  assert.deepEqual(args(['--package', 'dsl', '--allow-absent']), { selected: 'dsl', allowAbsent: true, pins: false, self: false });
  assert.deepEqual(args(['--package', 'agentrun', '--pins']), { selected: 'agentrun', allowAbsent: false, pins: true, self: false });
  assert.deepEqual(args(['--package', 'agentrun', '--pins', '--self']), { selected: 'agentrun', allowAbsent: false, pins: true, self: true });
  for (const bad of [['--package', 'dsl', '--canary'], ['--package', 'dsl', '--bogus'], ['--package', 'dsl', '--allow-absent', '--allow-absent'], ['--package'],
    ['--package', 'all', '--pins'], ['--package', 'serve', '--pins', '--allow-absent'], ['--package', 'serve', '--pins', '--pins'], ['--package', 'serve', '--self'], ['--package', 'serve', '--self', '--pins'], ['--package', 'serve', '--pins', '--self', '--self'], ['--package', 'all', '--pins', '--self']]) {
    assert.throws(() => args(bad), /Usage: node scripts\/verify-published\.mjs/, bad.join(' '));
  }
});
test('the command refuses bad arguments at its usage line, before any registry read', async () => {
  const run = args => exec(process.execPath, ['scripts/verify-published.mjs', ...args], { cwd: new URL('..', import.meta.url) }).then(() => '', error => String(error.stderr));
  for (const bad of [['--package', 'dsl', '--canary'], ['--canary', '--package', 'dsl']]) {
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
// npm serves a version's document minutes after the upload, and its tarball minutes after that (beta.102: 90 to 272 s), answering 404
// until then. A 404 the version must outgrow is npm still processing, asked again every 5 s, so the wait ends within 5 s of each.
test('a version npm shows only 16 minutes after publishing is still verified, asked every 5 s until it is, then its tarball likewise', () => fixture(async (root, receipt) => {
  let metadataCalls = 0, tarballCalls = 0, waited = 0, listedAt;
  const delays = [];
  const result = await verifyPublished(root, 'dsl', {
    now: () => waited,
    wait: async ms => { waited += ms; delays.push(ms); },
    fetchImpl: async url => {
      if (String(url).endsWith('.tgz')) { listedAt ??= waited; return waited < listedAt + 204_000 ? new Response(null, { status: 404 }) : new Response(bytes); }
      metadataCalls++;
      return waited < 976_000 ? new Response(null, { status: 404 }) : Response.json(metadata);
    },
  });
  assert.equal(result.status, 'passed');
  assert.equal(LISTING_POLL_MS, 5_000);
  assert.ok(delays.every(ms => ms === LISTING_POLL_MS), 'every wait 5 s, none backed off');
  assert.equal(listedAt, 980_000, 'the document 5 s at most after npm listed it');
  assert.equal(metadataCalls, 980_000 / 5_000 + 1);
  assert.equal(waited, listedAt + 205_000, 'the tarball 5 s at most after npm served it');
  assert.equal((await receipt()).packages[0].status, 'matched');
}));

test('the wait backs off from 5 s to 30 s', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 40].map(registryBackoffMs), [5000, 7500, 11250, 16875, 25313, 30000, 30000, 30000]);
});

test('a published version that never becomes visible fails after 20 minutes, asked every 5 s', () => fixture(async (root, receipt) => {
  let calls = 0, waited = 0;
  const delays = [];
  await assert.rejects(verifyPublished(root, 'dsl', {
    wait: async ms => { waited += ms; delays.push(ms); },
    fetchImpl: async () => { calls++; return new Response(null, { status: 404 }); },
  }), /HTTP 404/);
  assert.ok(delays.every(ms => ms === 5_000));
  assert.equal(waited, 20 * 60_000);
  assert.equal(calls, 20 * 60_000 / 5_000 + 1);
  assert.equal((await receipt()).status, 'failed');
}));

// A registry in trouble is not npm processing an upload: it is asked again after a backoff, a few dozen times in 20 minutes.
test('a registry that answers 503 or no answer at all, for 20 minutes, is retried with the backoff, then fails', () => fixture(async (root, receipt) => {
  for (const answer of [() => new Response(null, { status: 503 }), () => { throw new Error('socket hang up'); }]) {
    let calls = 0, waited = 0;
    const delays = [];
    await assert.rejects(verifyPublished(root, 'dsl', {
      wait: async ms => { waited += ms; delays.push(ms); },
      fetchImpl: async () => { calls++; return answer(); },
    }), /HTTP 503|socket hang up/);
    assert.deepEqual(delays.slice(0, 6), [5000, 7500, 11250, 16875, 25313, 30000]);
    assert.ok(delays.slice(5).every(ms => ms === 30_000));
    assert.ok(waited <= 20 * 60_000 && waited > 20 * 60_000 - 30_000, `waited ${waited} ms`);
    assert.ok(calls < 60, `${calls} requests in 20 minutes`);
    assert.equal((await receipt()).status, 'failed');
  }
}));

test('a 404 between answers of a registry in trouble does not reset its backoff, nor is it backed off itself', () => fixture(async (root) => {
  const delays = [];
  const answers = [503, 503, 404, 503, 200];
  await verifyPublished(root, 'dsl', {
    wait: async ms => { delays.push(ms); },
    fetchImpl: async url => (String(url).endsWith('.tgz') ? new Response(bytes) : answers[0] === 200 ? Response.json(metadata) : new Response(null, { status: answers.shift() })),
  });
  assert.deepEqual(delays, [5000, 7500, 5000, 11250]);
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

test('the install waits until both packuments of every package list the release version, and ends within 5 s of the last', async () => {
  let polls = 0, waited = 0;
  const seen = new Set();
  const asked = [];
  const result = await waitForRegistryVersions(registry, packages, {
    now: () => waited,
    wait: async ms => { waited += ms; polls++; },
    fetchImpl: async (url, init) => {
      const pkg = pkgFor(url);
      assert.ok(pkg, `unexpected URL ${url}`);
      seen.add(init.headers.accept);
      (asked[polls] ??= []).push(`${pkg.directory} ${init.headers.accept === PACKUMENT_ACCEPT.full ? 'full' : 'abbreviated'}`);
      // The full packument lists serve at once; the abbreviated one the installer reads lags 16 minutes, as npm did for beta.11's dsl.
      const lagging = pkg.directory === 'serve' && init.headers.accept === PACKUMENT_ACCEPT.abbreviated && waited < 976_000;
      return packument(pkg, !lagging);
    },
  });
  assert.equal(result.attempts, polls + 1);
  assert.ok(waited >= 976_000 && waited < 976_000 + 5_000, `waited ${waited} ms`);
  assert.deepEqual([...seen].sort(), Object.values(PACKUMENT_ACCEPT).sort());
  // The first poll asks for every packument; every later one only for the one still missing.
  assert.equal(asked[0].length, 2 * packages.length);
  assert.ok(asked.slice(1).every(each => each.length === 1 && each[0] === 'serve abbreviated'), JSON.stringify(asked.slice(1, 3)));
});

test('a packument that never lists the version fails after the 20 minute budget and names what is missing', async () => {
  let waited = 0, calls = 0;
  await assert.rejects(waitForRegistryVersions(registry, packages, {
    wait: async ms => { waited += ms; },
    fetchImpl: async (url, init) => { calls++; const pkg = pkgFor(url); return pkg.directory === 'jev' && init.headers.accept === PACKUMENT_ACCEPT.full ? new Response(null, { status: 404 }) : packument(pkg, pkg.directory !== 'serve'); },
  }), /never listed @parcha\/agentrun-jev@0\.1\.0-beta\.1 \(full: HTTP 404\), @parcha\/agentrun-serve@0\.1\.0-beta\.1 \(full\), @parcha\/agentrun-serve@0\.1\.0-beta\.1 \(abbreviated\)/);
  assert.ok(waited <= 20 * 60_000 && waited > 20 * 60_000 - 5_000, `waited ${waited} ms`);
  // Every 5 s, and after the first poll only for the three packuments still missing.
  const polls = 1 + (calls - 2 * packages.length) / 3;
  assert.equal(polls, 241, `${polls} polls in 20 minutes`);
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
  // A failed request is a registry in trouble: a poll is 10 s of requests and the backoff's wait, 33 of them in 20 minutes.
  const polled = polls / (2 * packages.length);
  assert.equal(polled, 33);
});

// A registry of two families: pi-coding-agent 1.1.0 imports an export of pi-codemode that pi-codemode 1.2.0 dropped, and its range ^1.1.0 reaches 1.2.0.
const FAMILY = '@earendil-works/';
async function familyRegistry(work) {
  const tarballs = new Map();
  const unserved = new Set();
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
    if (unserved.has(path)) { response.statusCode = 404; return response.end('{}'); }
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
  return { registry: `${base}/`, unserved, close: () => new Promise(done => server.close(done)) };
}
// The repository's pnpm lockfile (JSON is YAML): the root develops on the coding agent, which resolved pi-codemode at `codemode`.
const familyLock = (codemode = '1.1.0') => JSON.stringify({
  lockfileVersion: '9.0',
  importers: { '.': { devDependencies: { [`${FAMILY}pi-coding-agent`]: { specifier: '1.1.0', version: '1.1.0' } } } },
  packages: { [`${FAMILY}pi-coding-agent@1.1.0`]: { resolution: { integrity: 'sha512-agent' } }, [`${FAMILY}pi-codemode@${codemode}`]: { resolution: { integrity: 'sha512-codemode' } } },
  snapshots: { [`${FAMILY}pi-coding-agent@1.1.0`]: { dependencies: { [`${FAMILY}pi-codemode`]: codemode } }, [`${FAMILY}pi-codemode@${codemode}`]: {} },
});
const writeRootLock = async (root, codemode) => {
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'root', private: true }));
  await writeFile(join(root, 'pnpm-lock.yaml'), familyLock(codemode));
};
async function inRegistryFixture(fn, extraEnv = {}) {
  const work = await mkdtemp(join(tmpdir(), 'agentrun-family-registry-'));
  const registry = await familyRegistry(work);
  try {
    const root = join(work, 'root'); const consumer = join(work, 'consumer');
    await mkdir(root); await mkdir(consumer);
    await writeRootLock(root);
    const env = { ...process.env, npm_config_cache: join(work, 'cache'), npm_config_userconfig: join(work, 'npmrc'), npm_config_update_notifier: 'false' };
    Object.assign(env, extraEnv);
    await fn({ root, consumer, registry: registry.registry, unserved: registry.unserved, run: (command, args, options) => exec(command, args, { ...options, env }), load: () => exec(process.execPath, ['-e', "import('@earendil-works/pi-coding-agent').then(m => console.log(m.preamble))"], { cwd: consumer, env }) });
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
  await writeRootLock(root, '1.0.9');
  await rejectsWithNpmError(installRegistryConsumer(consumer, { requested: [`${FAMILY}pi-coding-agent@1.1.0`], root, registry, run }), consumer, /ETARGET|No matching version/);
}));
test('a version npm lists and does not serve yet is waited for, and one it never serves fails the install', () => inRegistryFixture(async ({ root, consumer, registry, run, unserved }) => {
  const tarball = `/tarballs/${FAMILY.replace('/', '-')}pi-codemode-1.1.0.tgz`;
  unserved.add(tarball);
  let refusal;
  const install = (wait, npm, now) => installRegistryConsumer(consumer, { requested: [`${FAMILY}pi-coding-agent@1.1.0`], root, registry, run: npm, wait, now });
  const lock = await install(async () => { unserved.delete(tarball); }, (...args) => run(...args).catch(error => { refusal = error; throw error; }));
  assert.match(refusal.stderr, /E404/);
  assert.equal(lock.packages[`node_modules/${FAMILY}pi-codemode`].version, '1.1.0');
  // Each install takes 20 s of the wait.
  let clock = 0, installs = 0;
  await assert.rejects(install(async ms => { clock += ms; }, async (command, args) => { if (args[0] !== 'install') return { stdout: '11.21.0' }; installs++; clock += 20_000; throw refusal; }, () => clock), refusal);
  assert.equal(installs, 9);
  assert.ok(clock <= UNSERVED_WAIT_MS + 20_000, `${clock} ms`);
}));
test('a package npm does not know fails the install at once', () => inRegistryFixture(async ({ root, consumer, registry, run }) => {
  await assert.rejects(installRegistryConsumer(consumer, { requested: ['not-a-package-here@1.0.0'], root, registry, run, wait: async () => assert.fail('it waited') }), error => /E404/.test(error.stderr));
}));
// `npm run -s` hands its children npm_config_loglevel=silent, which empties npm's stderr: the refusal must still say why.
test('the registry consumer\'s refusal names npm\'s reason when the caller silenced npm', () => inRegistryFixture(async ({ root, consumer, registry, run }) => {
  await writeRootLock(root, '1.0.9');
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
// npm's answers for a pin past its packuments: its version document, naming its tarball, and the tarball, the verified bytes. A test's
// `packuments` answers every other URL; `tarball` answers a tarball (at once with the verified bytes, unless a test says otherwise).
const tarballUrl = pkg => `${registry}${pkg.name}/-/${pkg.name.split('/')[1]}-${pkg.version}.tgz`;
const serving = (packuments, tarball = async () => new Response(bytes)) => async (url, init) => {
  const at = String(url);
  const pkg = packages.find(each => at === tarballUrl(each) || at === `${registry}${encodeURIComponent(each.name)}/${each.version}`);
  if (!pkg) return packuments(url, init);
  if (at === tarballUrl(pkg)) return tarball(pkg);
  return Response.json({ name: pkg.name, version: pkg.version, dist: { integrity: pkg.integrity, tarball: tarballUrl(pkg) } });
};

test('--pins waits until both packuments list every release package the package pins, and only those', () => fixture(async root => {
  await manifest(root, 'agentrun', { dependencies: { [serve.name]: serve.version, '@earendil-works/pi-ai': '1.5.2' } });
  await manifest(root, 'serve', { dependencies: { yaml: '2.8.0' } });
  let waited = 0;
  const asked = new Set();
  const listed = await waitForPins(root, 'agentrun', {
    now: () => waited,
    wait: async ms => { waited += ms; },
    fetchImpl: serving(async (url, init) => {
      asked.add(String(url));
      // serve's abbreviated packument, the one an install reads, lists it four minutes late.
      return packument(serve, !(init.headers.accept === PACKUMENT_ACCEPT.abbreviated && waited < 240_000));
    }),
  });
  assert.deepEqual(listed, [`${serve.name}@${serve.version}`]);
  assert.deepEqual([...asked], [`${registry}${encodeURIComponent(serve.name)}`], 'serve alone: pi-ai is not a release package');
  assert.ok(waited >= 240_000 && waited < 240_000 + 30_000, `waited ${waited} ms`);
}));

test('--pins with self waits for the package itself in the same wait, beside what it pins', () => fixture(async root => {
  await manifest(root, 'agentrun', { dependencies: { [serve.name]: serve.version } });
  await manifest(root, 'serve', { dependencies: { yaml: '2.8.0' } });
  const launcher = packages.find(pkg => pkg.directory === 'agentrun');
  let waited = 0;
  const asked = new Set();
  const listed = await waitForPins(root, 'agentrun', {
    self: true,
    now: () => waited,
    wait: async ms => { waited += ms; },
    fetchImpl: serving(async (url, init) => {
      asked.add(String(url));
      const pkg = String(url).endsWith(encodeURIComponent(serve.name)) ? serve : launcher;
      // The launcher, uploaded beside serve, lists two minutes late; serve at once.
      return packument(pkg, pkg === serve || waited >= 120_000);
    }),
  });
  assert.deepEqual(listed, [launcher, serve].sort((x, y) => packages.indexOf(x) - packages.indexOf(y)).map(pkg => `${pkg.name}@${pkg.version}`));
  assert.deepEqual([...asked].sort(), [launcher, serve].map(pkg => `${registry}${encodeURIComponent(pkg.name)}`).sort());
  assert.ok(waited >= 120_000 && waited < 120_000 + 30_000, `waited ${waited} ms`);
}));

test('--pins asks the registry nothing for a package that pins no release package', () => fixture(async root => {
  await manifest(root, 'dsl', { dependencies: { yaml: '2.8.0' } });
  assert.deepEqual(await waitForPins(root, 'dsl', { wait, fetchImpl: async url => assert.fail(`asked ${url}`) }), []);
}));

test('--pins fails, naming the pin, when the registry never lists it within the budget', () => fixture(async root => {
  await manifest(root, 'agentrun', { dependencies: { [serve.name]: serve.version } });
  await manifest(root, 'serve', {});
  let waited = 0;
  await assert.rejects(waitForPins(root, 'agentrun', { now: () => waited, wait: async ms => { waited += ms; }, fetchImpl: async () => new Response(null, { status: 404 }) }),
    /never listed @parcha\/agentrun-serve@0\.1\.0-beta\.1 \(full: HTTP 404\)/);
  assert.ok(waited <= 20 * 60_000, `waited ${waited} ms`);
  await assert.rejects(waitForPins(root, 'all', { wait }), /--pins selects one release package/);
}));

test('--pins counts a release package named as a peer or an optional dependency, as releaseLayers does', () => fixture(async root => {
  const kernel = packages.find(pkg => pkg.directory === 'run-adapters');
  await manifest(root, 'run-adapters-codex', { peerDependencies: { [kernel.name]: kernel.version }, optionalDependencies: { [serve.name]: serve.version } });
  await manifest(root, 'run-adapters', {});
  await manifest(root, 'serve', {});
  const asked = new Set();
  const listed = await waitForPins(root, 'run-adapters-codex', { wait, fetchImpl: serving(async url => { asked.add(String(url)); return packument(packages.find(pkg => String(url).endsWith(encodeURIComponent(pkg.name))), true); }) });
  assert.deepEqual(listed.sort(), [`${kernel.name}@${kernel.version}`, `${serve.name}@${serve.version}`].sort());
  assert.equal(asked.size, 2);
}));

// An install of the launcher needs serve and everything serve pins: npm refuses it with ETARGET while any of them is unlisted, at any
// depth. The wait is for that whole tree at once, in the plan's order, and for nothing outside it.
test('--pins waits for the whole release tree an install needs, not only the direct pins: serve, what serve pins, and what those pin', () => fixture(async root => {
  const dsl = packages.find(pkg => pkg.directory === 'dsl');
  const kernel = packages.find(pkg => pkg.directory === 'run-adapters');
  await manifest(root, 'agentrun', { dependencies: { [serve.name]: serve.version } });
  await manifest(root, 'serve', { dependencies: { [kernel.name]: kernel.version, [dsl.name]: dsl.version } });
  await manifest(root, 'run-adapters', { dependencies: { [dsl.name]: dsl.version } });
  await manifest(root, 'dsl', { dependencies: { yaml: '2.8.0' } });
  let waited = 0;
  const asked = new Set();
  const listed = await waitForPins(root, 'agentrun', {
    now: () => waited,
    wait: async ms => { waited += ms; },
    fetchImpl: serving(async url => {
      asked.add(String(url));
      const pkg = packages.find(each => String(url).endsWith(encodeURIComponent(each.name)));
      // serve is listed at once; dsl, two levels down, three minutes later.
      return packument(pkg, pkg !== dsl || waited >= 180_000);
    }),
  });
  assert.deepEqual(listed, packages.filter(pkg => [dsl, kernel, serve].includes(pkg)).map(pkg => `${pkg.name}@${pkg.version}`));
  assert.deepEqual([...asked].sort(), [dsl, kernel, serve].map(pkg => `${registry}${encodeURIComponent(pkg.name)}`).sort());
  assert.ok(waited >= 180_000, `waited ${waited} ms for dsl`);
}));

test('--pins never waits for the package itself, though a package it pins names it back: it is not published until the wait ends', () => fixture(async root => {
  const launcher = packages.find(pkg => pkg.directory === 'agentrun');
  await manifest(root, 'agentrun', { dependencies: { [serve.name]: serve.version } });
  await manifest(root, 'serve', { peerDependencies: { [launcher.name]: launcher.version } });
  const asked = [];
  const listed = await waitForPins(root, 'agentrun', { wait, fetchImpl: serving(async url => { asked.push(String(url)); return packument(String(url).endsWith(encodeURIComponent(serve.name)) ? serve : launcher, String(url).endsWith(encodeURIComponent(serve.name))); }) });
  assert.deepEqual(listed, [`${serve.name}@${serve.version}`]);
  assert.ok(asked.every(url => url.endsWith(encodeURIComponent(serve.name))), `asked ${asked.join(', ')}`);
}));

// beta.151: the launcher's latest moved at 13:33:12Z, once both packuments listed every pin, and an install of it at 13:33:18Z failed
// with E404 on pi-browser's tarball, 26 s after npm listed pi-browser. Listed is not installable: the wait goes on until npm serves
// each pin's tarball, the bytes the release verified.
test('--pins waits until npm serves each pin\'s tarball, not only until both packuments list it', () => fixture(async root => {
  await manifest(root, 'agentrun', { dependencies: { [serve.name]: serve.version } });
  await manifest(root, 'serve', {});
  let waited = 0;
  const tarballsAsked = [];
  const listed = await waitForPins(root, 'agentrun', {
    now: () => waited,
    wait: async ms => { waited += ms; },
    // Both packuments list serve at once; its tarball answers 404 for 90 s.
    fetchImpl: serving(async () => packument(serve, true), async pkg => { tarballsAsked.push(waited); return waited < 90_000 ? new Response(null, { status: 404 }) : new Response(bytes); }),
  });
  assert.deepEqual(listed, [`${serve.name}@${serve.version}`]);
  assert.ok(waited >= 90_000 && waited < 90_000 + LISTING_POLL_MS + 1, `ended ${waited} ms in, within one poll of the tarball being served`);
  assert.ok(tarballsAsked.length > 1 && tarballsAsked.every((at, index) => index === 0 || at - tarballsAsked[index - 1] === LISTING_POLL_MS), `asked every 5 s: ${tarballsAsked.join(', ')}`);
}));

test('--pins fails, naming the pin, when npm lists it but never serves its tarball within the budget', () => fixture(async root => {
  await manifest(root, 'agentrun', { dependencies: { [serve.name]: serve.version } });
  await manifest(root, 'serve', {});
  let waited = 0;
  await assert.rejects(waitForPins(root, 'agentrun', {
    now: () => waited,
    wait: async ms => { waited += ms; },
    fetchImpl: serving(async () => packument(serve, true), async () => new Response(null, { status: 404 })),
  }), /never served the tarball of @parcha\/agentrun-serve@0\.1\.0-beta\.1: HTTP 404/);
  assert.ok(waited <= 20 * 60_000 && waited > 20 * 60_000 - LISTING_POLL_MS - 1, `waited ${waited} ms`);
}));

// A 200 whose body breaks off: the connection dropped after npm answered.
const brokenBody = () => new Response(new ReadableStream({ start(controller) { controller.error(new Error('socket hang up')); } }));

test('--pins asks again, with the backoff, when npm answers 200 and the body breaks off, for the version document and the tarball', () => fixture(async root => {
  await manifest(root, 'agentrun', { dependencies: { [serve.name]: serve.version } });
  await manifest(root, 'serve', {});
  let waited = 0;
  const delays = [];
  let documents = 0;
  let tarballs = 0;
  const served = serving(async () => packument(serve, true));
  const listed = await waitForPins(root, 'agentrun', {
    now: () => waited,
    wait: async ms => { delays.push(ms); waited += ms; },
    fetchImpl: async (url, init) => {
      const at = String(url);
      if (at === `${registry}${encodeURIComponent(serve.name)}/${serve.version}` && documents++ < 1) return brokenBody();
      if (at === tarballUrl(serve) && tarballs++ < 2) return brokenBody();
      return served(url, init);
    },
  });
  assert.deepEqual(listed, [`${serve.name}@${serve.version}`]);
  assert.deepEqual(delays, [5000, 5000, 7500], 'each broken body is a registry in trouble, asked again with the backoff');
}));

test('--pins fails within the budget, naming the tarball, when every body npm sends for it breaks off', () => fixture(async root => {
  await manifest(root, 'agentrun', { dependencies: { [serve.name]: serve.version } });
  await manifest(root, 'serve', {});
  let waited = 0;
  await assert.rejects(waitForPins(root, 'agentrun', {
    now: () => waited,
    wait: async ms => { waited += ms; },
    fetchImpl: serving(async () => packument(serve, true), async () => brokenBody()),
  }), error => /body of the tarball of @parcha\/agentrun-serve@0\.1\.0-beta\.1 broke off: socket hang up/.test(error.message));
  assert.ok(waited <= 20 * 60_000, `waited ${waited} ms`);
}));

test('--pins fails at once when the tarball npm serves is not the archive the release verified', () => fixture(async root => {
  await manifest(root, 'agentrun', { dependencies: { [serve.name]: serve.version } });
  await manifest(root, 'serve', {});
  await assert.rejects(waitForPins(root, 'agentrun', {
    wait: async () => assert.fail('a tarball with other bytes is not waited out'),
    fetchImpl: serving(async () => packument(serve, true), async () => new Response(Buffer.from('other bytes'))),
  }), /tarball npm serves for @parcha\/agentrun-serve@0\.1\.0-beta\.1 differs from the verified archive/);
}));

test('packuments a registry in trouble does not serve (429, 5xx, a body it can\'t read) are asked again with the backoff; unlisted ones every 5 s', async () => {
  for (const [trouble, answer] of [['429', () => new Response(null, { status: 429 })], ['502', () => new Response(null, { status: 502 })], ['unreadable', () => new Response('{', { status: 200 })]]) {
    const delays = [];
    let polls = 0;
    await waitForRegistryVersions(registry, packages, {
      wait: async ms => { delays.push(ms); polls++; },
      // serve's full packument is in trouble for three polls, then lists the version; the others list it from the start.
      fetchImpl: async (url, init) => {
        const pkg = pkgFor(url);
        return pkg.directory === 'serve' && init.headers.accept === PACKUMENT_ACCEPT.full && polls < 3 ? answer() : packument(pkg, true);
      },
    });
    assert.deepEqual(delays, [5000, 7500, 11250], trouble);
  }
  const delays = [];
  let polls = 0;
  await waitForRegistryVersions(registry, packages, {
    wait: async ms => { delays.push(ms); polls++; },
    fetchImpl: async (url, init) => { const pkg = pkgFor(url); return pkg.directory === 'serve' && polls < 3 ? (init.headers.accept === PACKUMENT_ACCEPT.full ? new Response(null, { status: 404 }) : packument(pkg, false)) : packument(pkg, true); },
  });
  assert.deepEqual(delays, [5000, 5000, 5000], 'a 404 and a packument without the version are npm processing');
});

test("the workflow views install in a registry consumer of their own, with the DSL and the lockfile's React, never beside chord's exact React peer", () => {
  const pkg = (directory, name) => ({ directory, name, version: '0.1.0-beta.9', integrity: `sha512-${directory}` });
  const packages = [pkg('dsl', '@parcha/agentrun-dsl'), pkg('serve', '@parcha/agentrun-serve'), pkg('workflow-ui', '@parcha/agentrun-workflow-ui')];
  const lock = { 'node_modules/react': { version: '18.3.1' }, 'node_modules/react-dom': { version: '18.3.1' } };
  const { together, views } = registryConsumers(packages, lock);
  assert.deepEqual(together.map(each => each.directory), ['dsl', 'serve']);
  assert.deepEqual(views, [{ name: '@parcha/agentrun-workflow-ui', installed: [packages[2], packages[0]],
    requested: ['@parcha/agentrun-workflow-ui@0.1.0-beta.9', '@parcha/agentrun-dsl@0.1.0-beta.9', 'react@18.3.1', 'react-dom@18.3.1'] }]);
  assert.deepEqual(registryConsumers(packages.slice(0, 2), lock).views, [], 'no views in the plan, no consumer for them');
  assert.throws(() => registryConsumers(packages, {}), /installs no react and react-dom/);
});

test("a failed check's note holds npm's error lines, or its first line, and no address", () => {
  const refused = ['Command failed: npm install --registry=https://registry.npmjs.org/ one@1.0.0', 'npm error code E404', 'npm error 404', 'npm error 404 Not Found - GET https://registry.npmjs.org/one/-/one-1.0.0.tgz - Not found',
    'npm error A complete log of this run can be found in: debug-0.log'].join('\n');
  assert.equal(errorNote(refused), '::error::npm error code E404; npm error 404 Not Found - GET [address] - Not found');
  assert.equal(errorNote('Command failed: npm install --registry=https://registry.npmjs.org/ one@1.0.0\n'), '::error::Command failed: npm install --registry=[address] one@1.0.0');
  const conflict = ['npm error code ERESOLVE', 'npm error ERESOLVE unable to resolve dependency tree', 'npm error', 'npm error While resolving: three@1.0.0', 'npm error Could not resolve dependency:', 'npm error peer react@"19.3.0" from one@1.0.0'].join('\n');
  assert.equal(errorNote(conflict), '::error::npm error code ERESOLVE; npm error ERESOLVE unable to resolve dependency tree; npm error peer react@"19.3.0" from one@1.0.0');
  assert.equal(errorNote('100% of it\r\n::warning::two'), '::error::100%25 of it');
  assert.equal(errorNote('x'.repeat(900)).length, '::error::'.length + 300);
});

test('a failed check ends red and writes its note at GitHub alone', async () => {
  const run = GITHUB_ACTIONS => exec(process.execPath, [new URL('./verify-published.mjs', import.meta.url).pathname, '--package', 'nothing-here', '--pins'], { env: { ...process.env, GITHUB_ACTIONS } })
    .then(() => assert.fail('it ended green'), ({ code, stderr }) => [code, stderr.trim().split('\n')]);
  const said = '--pins selects one release package, not nothing-here';
  assert.deepEqual(await run(''), [1, [said]]);
  assert.deepEqual(await run('true'), [1, [said, `::error::${said}`]]);
});
