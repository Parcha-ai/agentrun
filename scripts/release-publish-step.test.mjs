// The release workflow's publish step, run whole in a scratch directory: a stub npm that records each publish, a stub
// verify-published that answers as the registry would, and a publish set of three packages in two layers (c depends on a and b).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const exec = promisify(execFile);
const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
const step = (() => {
  const name = workflow.indexOf('- name: Publish exact verified archives in dependency order');
  const start = workflow.indexOf('run: |\n', name) + 'run: |\n'.length;
  const end = workflow.indexOf('\n      - name:', start);
  assert.ok(name > 0 && start > name && end > start, 'release.yml has the publish step');
  return workflow.slice(start, end).split('\n').map(line => line.replace(/^ {10}/, '')).join('\n');
})();

// Stub verify-published: --allow-absent exits 3 (absent), 0 (EXISTING: the same bytes are there) or 1 (MISMATCH: other bytes);
// --pins passes once the stub registry holds every package this one pins (c pins a and b: each published or found), and fails for
// a package in UNLISTED, whose pins the registry never lists; a plain verification waits a little, so the waits can be seen to
// overlap, then passes unless the package is BAD.
const verifier = `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const [, , , pkg, flag] = process.argv;
const has = name => (process.env[name] ?? '').split(' ').includes(pkg);
const log = event => appendFileSync('events.log', event + ' ' + pkg + '\\n');
if (flag === '--allow-absent') { if (has('EXISTING')) { log('exists'); process.exit(0); } if (has('MISMATCH')) { log('mismatch'); process.exit(1); } process.exit(3); }
if (flag === '--pins') {
  const held = readFileSync('events.log', 'utf8').split('\\n');
  const listed = !has('UNLISTED') && ({ c: ['a', 'b'] }[pkg] ?? []).every(dep => held.includes('publish ' + dep) || held.includes('exists ' + dep));
  log(listed ? 'pins' : 'pins-unlisted');
  process.exit(listed ? 0 : 1);
}
log('wait');
setTimeout(() => {
  log(has('BAD') ? 'failed' : 'verified');
  writeFileSync('.release/published-' + pkg + '.json', JSON.stringify({ status: has('BAD') ? 'failed' : 'passed' }));
  process.exit(has('BAD') ? 1 : 0);
}, 1000);
`;
const preflight = `export const releasePackages = ['a', 'b', 'c'];
export const releaseLayers = directories => [directories.filter(d => d !== 'c'), ['c']];
`;

async function publish(env) {
  const dir = await mkdtemp(join(tmpdir(), 'agentrun-publish-run-'));
  try {
    await mkdir(join(dir, 'scripts'));
    await mkdir(join(dir, 'bin'));
    await mkdir(join(dir, '.release'));
    await writeFile(join(dir, 'scripts/release-preflight.mjs'), preflight);
    await writeFile(join(dir, 'scripts/verify-published.mjs'), verifier);
    await writeFile(join(dir, '.release/release-plan.json'), JSON.stringify({ packages: ['a', 'b', 'c'].map(directory => ({ directory, filename: `${directory}.tgz` })) }));
    // Stub npm: records each publish; a package named in PUBLISH_FAILS is refused, as npm refuses a publish it cannot complete.
    await writeFile(join(dir, 'bin/npm'), '#!/bin/sh\nfor arg; do case "$arg" in .release/packages/*) pkg=$(echo "${arg#.release/packages/}" | sed "s/\\.tgz$//"); case " $PUBLISH_FAILS " in *" $pkg "*) echo "publish-failed $pkg" >> events.log; exit 1;; esac; echo "publish $pkg" >> events.log;; esac; done\n');
    await chmod(join(dir, 'bin/npm'), 0o755);
    await writeFile(join(dir, 'events.log'), '');
    const result = await exec('bash', ['-e', '-c', step], { cwd: dir, env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, RELEASE_TAG: 'v0.1.0-beta.99', ...env } })
      .then(out => ({ status: 0, ...out }), error => ({ status: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }));
    const receipt = async directory => { try { return JSON.parse(await readFile(join(dir, `.release/published-${directory}.json`), 'utf8')).status; } catch { return undefined; } };
    return { ...result, events: (await readFile(join(dir, 'events.log'), 'utf8')).trim().split('\n').filter(Boolean), receipts: { a: await receipt('a'), b: await receipt('b'), c: await receipt('c') } };
  } finally { await rm(dir, { recursive: true, force: true }); }
}

const publishes = events => events.filter(event => /^publish(-failed)? /.test(event));

// Every layer goes out in dependency order, each package once the registry lists the packages it pins; then every package
// published waits for the registry and is verified at once.
test('every layer is published in dependency order, then every published package waits for the registry together', async () => {
  const { status, stderr, events } = await publish({});
  assert.equal(status, 0, stderr);
  assert.deepEqual(publishes(events), ['publish a', 'publish b', 'publish c'], 'the second layer goes out after the first');
  assert.deepEqual(events.filter(event => /^(wait|verified) /.test(event)).sort(), ['verified a', 'verified b', 'verified c', 'wait a', 'wait b', 'wait c']);
  assert.ok(events.indexOf('publish c') < events.indexOf('wait a'), 'verification starts once every layer is out');
  assert.ok(events.indexOf('wait c') < events.indexOf('verified a'), 'the waits of both layers overlap');
});

// beta.67 and beta.68: npm accepted @parcha/agentrun, which pins @parcha/agentrun-serve exactly, and listed it minutes before it
// listed serve (beta.68: the launcher at 17:12:08Z, serve at 17:16:07Z), so `npm i @parcha/agentrun` failed with ETARGET between.
test('a package goes out only once the registry lists every package it pins, so its install never meets ETARGET', async () => {
  const { status, stderr, events } = await publish({});
  assert.equal(status, 0, stderr);
  assert.ok(events.includes('pins c'), 'c, which pins a and b, asks the registry for them');
  assert.ok(events.indexOf('publish b') < events.indexOf('pins c') && events.indexOf('pins c') < events.indexOf('publish c'), 'after its pins went out, before it goes out');
  assert.ok(!events.includes('pins-unlisted c'));
});

test('a package whose pins the registry never lists is not published, and what went out before it is verified', async () => {
  const { status, stderr, events, receipts } = await publish({ UNLISTED: 'c' });
  assert.equal(status, 1);
  assert.ok(events.includes('pins-unlisted c') && !events.includes('publish c'), 'c never goes out');
  assert.deepEqual(receipts, { a: 'passed', b: 'passed', c: undefined });
  assert.match(stderr, /the registry never listed the packages c pins; the packages published before it were verified, nothing after it was published/);
});

test('a failed verification fails the release, after every published package was verified', async () => {
  const { status, stderr, events, receipts } = await publish({ BAD: 'b' });
  assert.notEqual(status, 0);
  assert.match(stderr, /a published package failed verification against the registry: b/);
  assert.ok(events.includes('verified a') && events.includes('verified c'), 'the other packages are still verified');
  assert.deepEqual(receipts, { a: 'passed', b: 'failed', c: 'passed' }, 'each receipt says what the registry holds');
});

test('a resumed release skips a version already published with the same bytes, and verifies the rest', async () => {
  const { status, stderr, events } = await publish({ EXISTING: 'a' });
  assert.equal(status, 0, stderr);
  assert.ok(events.includes('exists a') && !events.includes('publish a') && !events.includes('wait a'), 'a is neither published again nor waited on');
  assert.ok(events.includes('publish b') && events.includes('verified b') && events.includes('publish c') && events.includes('verified c'));
});

test('a version already published with other bytes is never published over, nothing after it goes out, and what went out before it is verified', async () => {
  const { status, stderr, events, receipts } = await publish({ MISMATCH: 'b' });
  assert.equal(status, 1);
  assert.ok(events.includes('mismatch b') && !events.includes('publish b'), 'b is refused, not republished');
  assert.ok(!events.includes('publish c'), 'nothing after it is published');
  assert.ok(events.includes('verified a'), 'a, already live, is verified');
  assert.deepEqual(receipts, { a: 'passed', b: undefined, c: undefined });
  assert.match(stderr, /the registry check of b stopped the release \(exit 1\); the packages published before it were verified, nothing after it was published/);
});

test('a publish that fails partway still verifies what was published, then stops before anything after it', async () => {
  const { status, stderr, events, receipts } = await publish({ PUBLISH_FAILS: 'b' });
  assert.notEqual(status, 0);
  assert.match(stderr, /publishing b failed; the packages published before it were verified, nothing after it was published/);
  assert.deepEqual(publishes(events), ['publish a', 'publish-failed b']);
  assert.ok(events.includes('verified a'), 'a, already live, is verified');
  assert.deepEqual(receipts, { a: 'passed', b: undefined, c: undefined }, 'a\'s receipt says what the registry holds; nothing claims b or c');
  assert.ok(!events.includes('publish c'), 'the next layer is never published');
});
