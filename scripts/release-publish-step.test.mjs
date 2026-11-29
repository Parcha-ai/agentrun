// The release workflow's publish step, run whole in a scratch directory: a stub npm that records each publish, a stub
// verify-published that answers as the registry would, and a publish set of three packages in two layers (c depends on a and b).
// c is the launcher: its manifest names the oldest hosted serve it needs, and the real hold (scripts/hosted-serve-floor.mjs)
// reads hosted's version from a local server standing in for hosted's GET /v2/capabilities. The launcher-after-hosted job's
// publish step runs the same way and in the same directory, so it finds the .release/ the publish step left, as the job finds
// it in the publish job's retained artifact. Its other steps (the artifact, the fresh install) are in release-workflow.test.mjs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const exec = promisify(execFile);
const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
// A step's run block, by its name, in the job named, and where the step starts.
const runOf = (job, name) => {
  const jobAt = workflow.indexOf(`\n  ${job}:\n`);
  const at = workflow.indexOf(`- name: ${name}\n`, jobAt);
  const start = workflow.indexOf('run: |\n', at) + 'run: |\n'.length;
  const end = workflow.indexOf('\n      - name:', start);
  assert.ok(jobAt > 0 && at > jobAt && start > at && end > start, `release.yml's ${job} job has the step "${name}"`);
  return { at, run: workflow.slice(start, end).split('\n').map(line => line.replace(/^ {10}/, '')).join('\n') };
};
const { at: stepAt, run: step } = runOf('publish', 'Publish exact verified archives in dependency order');
const launcher = () => runOf('launcher-after-hosted', 'Publish the held packages once hosted serves their floor');

// Stub verify-published: --allow-absent exits 3 (absent), 0 (EXISTING, or published by an earlier run: the same bytes are there)
// or 1 (MISMATCH: other bytes); --pins passes once the stub registry holds every package this one pins (c pins a and b: each
// published or found), and fails for a package in UNLISTED, whose pins the registry never lists; a plain verification waits a
// little, so the waits can be seen to overlap, then passes unless the package is BAD.
const verifier = `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const [, , , pkg, flag] = process.argv;
const has = name => (process.env[name] ?? '').split(' ').includes(pkg);
const log = event => appendFileSync('events.log', event + ' ' + pkg + '\\n');
if (flag === '--allow-absent') {
  if (has('EXISTING') || readFileSync('events.log', 'utf8').split('\\n').includes('publish ' + pkg)) { log('exists'); process.exit(0); }
  if (has('MISMATCH')) { log('mismatch'); process.exit(1); }
  process.exit(3);
}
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
// The real hold, run from the scratch directory as its root; the retries' waits are skipped.
const hold = `import { main } from ${JSON.stringify(new URL('./hosted-serve-floor.mjs', import.meta.url).href)};
const { code, line } = await main(process.argv, { root: process.cwd(), wait: async () => {} });
console.log(line);
process.exitCode = code;
`;
// The real dist-tag pick, run from the scratch directory as its root against the stub registry's dist-tags; waits skipped.
const distTag = registry => `import { main } from ${JSON.stringify(new URL('./publish-dist-tag.mjs', import.meta.url).href)};
const { code, tag, line } = await main(process.argv, { root: process.cwd(), registry: ${JSON.stringify(registry)}, wait: async () => {} });
if (tag) console.log(tag);
console.error(line);
process.exitCode = code;
`;
const FLOOR = '0.1.0-beta.68';
const manifests = { a: { name: '@scope/a', version: '0.1.0-beta.99' }, b: { name: '@scope/b', version: '0.1.0-beta.99' }, c: { name: '@scope/launcher', version: '0.4.38', agentrun: { hostedServeFloor: FLOOR } } };


// Each run of `runs` is a step again in the same directory, as "Re-run failed jobs" runs it against the same registry: its env;
// `hosted`, what hosted's capabilities answer (a serve version, or a status with no version); and `job`: 'publish' (the default)
// or 'launcher', the launcher-after-hosted job's step, whose HELD is the last publish run's `held` output unless the run names
// one; `latest`, npm's latest for the launcher on the stub registry (a version, the default 0.4.37, older than c's; null for a
// package npm does not have, a 404; or a status). Every result's events are its own, and so are its outputs (GITHUB_OUTPUT, as
// name => value), its step summary, its npm command lines and its dist-tags reads.
async function publishRuns(runs) {
  const dir = await mkdtemp(join(tmpdir(), 'agentrun-publish-run-'));
  let current;
  const asked = [];
  const registryAsked = [];
  // The fake hosted answers under a path of its own, so another process probing local ports is neither answered nor counted, and
  // each answer closes its connection, so one request is one try. npm's dist-tags answer under the same path, as /-/package/....
  const prefix = `/${randomUUID()}`;
  const server = createServer((request, response) => {
    if (!request.url.startsWith(`${prefix}/`)) { response.writeHead(404, { connection: 'close' }); response.end(); return; }
    if (request.url.startsWith(`${prefix}/-/package/`)) {
      registryAsked.push(request.url.slice(prefix.length));
      const { latest = '0.4.37' } = current;
      if (latest === null || typeof latest === 'number') { response.writeHead(latest ?? 404, { connection: 'close' }); response.end(); return; }
      response.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      response.end(JSON.stringify({ latest }));
      return;
    }
    asked.push(request.url.slice(prefix.length));
    const { hosted = FLOOR } = current;
    if (typeof hosted === 'number') { response.writeHead(hosted, { connection: 'close' }); response.end(); return; }
    response.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
    response.end(JSON.stringify({ contract: 'agentrun.v2/0', server: { name: '@parcha/agentrun-serve', version: hosted } }));
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  try {
    await mkdir(join(dir, 'scripts'));
    await mkdir(join(dir, 'bin'));
    await mkdir(join(dir, '.release'));
    for (const [directory, manifest] of Object.entries(manifests)) {
      await mkdir(join(dir, 'packages', directory), { recursive: true });
      await writeFile(join(dir, 'packages', directory, 'package.json'), JSON.stringify(manifest));
    }
    await writeFile(join(dir, 'scripts/release-preflight.mjs'), preflight);
    await writeFile(join(dir, 'scripts/verify-published.mjs'), verifier);
    await writeFile(join(dir, 'scripts/hosted-serve-floor.mjs'), hold);
    await writeFile(join(dir, 'scripts/publish-dist-tag.mjs'), distTag(`http://127.0.0.1:${server.address().port}${prefix}/`));
    await writeFile(join(dir, '.release/release-plan.json'), JSON.stringify({ packages: ['a', 'b', 'c'].map(directory => ({ directory, filename: `${directory}.tgz` })) }));
    // Stub npm: records every command line and each publish; a package named in PUBLISH_FAILS is refused, as npm refuses a publish
    // it cannot complete.
    await writeFile(join(dir, 'bin/npm'), '#!/bin/sh\necho "$*" >> npm.log\nfor arg; do case "$arg" in .release/packages/*) pkg=$(echo "${arg#.release/packages/}" | sed "s/\\.tgz$//"); case " $PUBLISH_FAILS " in *" $pkg "*) echo "publish-failed $pkg" >> events.log; exit 1;; esac; echo "publish $pkg" >> events.log;; esac; done\n');
    await chmod(join(dir, 'bin/npm'), 0o755);
    await writeFile(join(dir, 'events.log'), '');
    await writeFile(join(dir, 'npm.log'), '');
    const results = [];
    let seen = 0;
    let seenNpm = 0;
    let held = '';
    for (const run of runs) {
      current = run;
      asked.length = 0;
      registryAsked.length = 0;
      const { hosted, latest, job = 'publish', ...env } = run;
      const output = join(dir, 'github-output');
      const summary = join(dir, 'step-summary');
      await writeFile(output, '');
      await writeFile(summary, '');
      const script = job === 'launcher' ? launcher().run : step;
      const result = await exec('bash', ['-e', '-c', script], { cwd: dir, env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, RELEASE_TAG: 'v0.1.0-beta.99',
        HOSTED_CAPABILITIES_URL: `http://127.0.0.1:${server.address().port}${prefix}/v2/capabilities`, AGENTRUN_TELEMETRY: '0', GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary,
        ...(job === 'launcher' ? { HELD: held } : {}), ...env } })
        .then(out => ({ status: 0, ...out }), error => ({ status: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }));
      const receipt = async directory => { try { return JSON.parse(await readFile(join(dir, `.release/published-${directory}.json`), 'utf8')).status; } catch { return undefined; } };
      const events = (await readFile(join(dir, 'events.log'), 'utf8')).trim().split('\n').filter(Boolean);
      const npm = (await readFile(join(dir, 'npm.log'), 'utf8')).trim().split('\n').filter(Boolean);
      const outputs = Object.fromEntries((await readFile(output, 'utf8')).split('\n').filter(Boolean).map(line => line.split(/=(.*)/s).slice(0, 2)));
      if (job === 'publish') held = outputs.held ?? '';
      results.push({ ...result, events: events.slice(seen), asked: [...asked], registryAsked: [...registryAsked], npm: npm.slice(seenNpm), outputs, summary: await readFile(summary, 'utf8'),
        receipts: { a: await receipt('a'), b: await receipt('b'), c: await receipt('c') } });
      seen = events.length;
      seenNpm = npm.length;
    }
    return results;
  } finally {
    await new Promise(done => server.close(done));
    await rm(dir, { recursive: true, force: true });
  }
}
const publish = async env => (await publishRuns([env]))[0];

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


// The launcher (c) calls hosted routes that a serve older than its floor answers 404. While hosted runs such a serve the publish
// step holds it: every other package goes out, the step passes and names the held package in its `held` output, so the release
// finishes and only the launcher waits, for the launcher-after-hosted job, and `latest` never names a CLI hosted can't serve.
const HOLD_LINE = /^@scope\/launcher 0\.4\.38 was not published: hosted serves 0\.1\.0-beta\.67 \(http:\/\/127\.0\.0\.1:\d+\/[0-9a-f-]+\/v2\/capabilities\), older than 0\.1\.0-beta\.68/;
const warnings = stdout => stdout.split('\n').filter(line => line.startsWith('::warning::')).map(line => line.slice('::warning::'.length));

test('both steps read hosted\'s capabilities from the URL the workflow names, api.agentrun.ai by default', () => {
  for (const [at, run] of [[stepAt, step], [launcher().at, launcher().run]]) {
    const block = workflow.slice(at, workflow.indexOf('run: |\n', at));
    assert.match(block, /\n {8}env:\n {10}HOSTED_CAPABILITIES_URL: https:\/\/api\.agentrun\.ai\/v2\/capabilities\n/);
    assert.match(run, /node scripts\/hosted-serve-floor\.mjs --package "\$package" --hosted "\$HOSTED_CAPABILITIES_URL"/);
  }
});

test('hosted below the launcher\'s floor: every other package is published and verified, the launcher is held, and the step passes with it in `held` and a warning', async () => {
  const { status, stdout, stderr, events, receipts, asked, outputs, summary } = await publish({ hosted: '0.1.0-beta.67' });
  assert.equal(status, 0, stderr);
  assert.deepEqual(publishes(events), ['publish a', 'publish b'], 'the launcher never goes out');
  assert.deepEqual(receipts, { a: 'passed', b: 'passed', c: undefined });
  assert.deepEqual(asked, ['/v2/capabilities'], 'hosted is asked once, for the launcher alone');
  assert.deepEqual(outputs, { held: 'c' }, 'the held package\'s directory, for the job that publishes it');
  const [line, ...more] = warnings(stdout);
  assert.deepEqual(more, [], stdout);
  assert.match(line, HOLD_LINE);
  assert.match(line, /Once hosted serves 0\.1\.0-beta\.68 or newer, use "Re-run failed jobs" on this run: it re-runs launcher-after-hosted, which publishes @scope\/launcher\./);
  assert.ok(summary.includes(line), 'and in the step summary');
  assert.doesNotMatch(stderr, /was not published/, 'a hold is not a failure');
});

test('hosted at or above the floor: the launcher is published after its pins, and nothing is held', async () => {
  for (const hosted of [FLOOR, '0.1.0-beta.69', '0.1.0']) {
    const { status, stderr, stdout, events, receipts, outputs, summary } = await publish({ hosted });
    assert.equal(status, 0, stderr);
    assert.deepEqual(publishes(events), ['publish a', 'publish b', 'publish c'], hosted);
    assert.ok(events.indexOf('pins c') < events.indexOf('publish c'));
    assert.deepEqual(receipts, { a: 'passed', b: 'passed', c: 'passed' });
    assert.ok(stdout.includes(`hosted serves ${hosted}`), stdout);
    assert.deepEqual(outputs, { held: '' }, 'the job that waits for hosted is skipped');
    assert.deepEqual(warnings(stdout), []);
    assert.equal(summary, '');
  }
});

test('hosted unreadable: the launcher is held, and the warning says why', async () => {
  const { status, stdout, events, receipts, asked, outputs } = await publish({ hosted: 503 });
  assert.equal(status, 0);
  assert.deepEqual(publishes(events), ['publish a', 'publish b']);
  assert.deepEqual(receipts, { a: 'passed', b: 'passed', c: undefined });
  assert.equal(asked.length, 4, 'a few bounded tries');
  assert.deepEqual(outputs, { held: 'c' });
  const [line, ...more] = warnings(stdout);
  assert.deepEqual(more, []);
  assert.match(line, /^@scope\/launcher 0\.4\.38 was not published: hosted's serve version could not be read from \S+ \(HTTP 503, after 4 tries\)/);
  assert.match(line, /0\.1\.0-beta\.68/);
});

test('hosted unreachable: the launcher is held', async () => {
  // A port nothing listens on: one a server just let go.
  const spare = createServer();
  await new Promise(done => spare.listen(0, '127.0.0.1', done));
  const { port } = spare.address();
  await new Promise(done => spare.close(done));
  const { status, stdout, events, outputs } = await publish({ HOSTED_CAPABILITIES_URL: `http://127.0.0.1:${port}/v2/capabilities` });
  assert.equal(status, 0);
  assert.deepEqual(publishes(events), ['publish a', 'publish b']);
  assert.deepEqual(outputs, { held: 'c' });
  assert.ok(stdout.includes(`could not be read from http://127.0.0.1:${port}/v2/capabilities (the request failed: ECONNREFUSED, after 4 tries)`), stdout);
});

test('a failed verification still fails the step when the launcher is held as well', async () => {
  const { status, stderr, stdout, outputs } = await publish({ hosted: '0.1.0-beta.67', BAD: 'b' });
  assert.equal(status, 1);
  assert.match(stderr, /a published package failed verification against the registry: b/);
  assert.equal(warnings(stdout).length, 1, 'the hold is still said');
  assert.deepEqual(outputs, { held: 'c' });
});

test('a stop before the launcher is reported as before, and hosted is not asked', async () => {
  const { status, stderr, stdout, asked, outputs } = await publish({ PUBLISH_FAILS: 'b', hosted: '0.1.0-beta.67' });
  assert.notEqual(status, 0);
  assert.deepEqual(asked, []);
  assert.match(stderr, /publishing b failed; the packages published before it were verified, nothing after it was published/);
  assert.deepEqual(warnings(stdout), []);
  assert.deepEqual(outputs, { held: '' });
});

// launcher-after-hosted: publish passed with the launcher held. The job asks hosted again with the same bounds and URL and
// publishes the held archive the publish job retained, with publish's flags; below the floor it fails with the same line, and
// "Re-run failed jobs" re-runs it alone.
test('launcher-after-hosted, hosted still below the floor: nothing is published and the job fails in one line that names the re-run', async () => {
  const [, run] = await publishRuns([{ hosted: '0.1.0-beta.67' }, { job: 'launcher', hosted: '0.1.0-beta.67' }]);
  assert.equal(run.status, 1);
  assert.deepEqual(publishes(run.events), []);
  assert.deepEqual(run.asked, ['/v2/capabilities']);
  const lines = run.stderr.trim().split('\n');
  assert.equal(lines.length, 1, run.stderr);
  assert.match(lines[0], HOLD_LINE);
  assert.match(lines[0], /use "Re-run failed jobs" on this run: it re-runs launcher-after-hosted/);
  assert.ok(run.stdout.includes(`::error::${lines[0]}`), 'an annotation on the run');
  assert.ok(run.summary.includes(lines[0]));
});

test('launcher-after-hosted, hosted unreadable: the job fails and says why', async () => {
  const [, run] = await publishRuns([{ hosted: '0.1.0-beta.67' }, { job: 'launcher', hosted: 503 }]);
  assert.equal(run.status, 1);
  assert.deepEqual(publishes(run.events), []);
  assert.equal(run.asked.length, 4);
  assert.match(run.stderr.trim(), /^@scope\/launcher 0\.4\.38 was not published: hosted's serve version could not be read from \S+ \(HTTP 503, after 4 tries\)/);
});

test('launcher-after-hosted, hosted at the floor: only the held archive is published, from the retained .release/, after its pins, then verified', async () => {
  const [, run] = await publishRuns([{ hosted: '0.1.0-beta.67' }, { job: 'launcher', hosted: FLOOR }]);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(publishes(run.events), ['publish c'], 'the launcher alone');
  assert.ok(!run.events.some(event => / [ab]$/.test(event)), 'a and b, published by the publish job, are not asked about');
  assert.ok(run.events.indexOf('pins c') < run.events.indexOf('publish c'));
  assert.deepEqual(run.events.filter(event => /^(wait|verified) /.test(event)), ['wait c', 'verified c']);
  assert.equal(run.receipts.c, 'passed');
  assert.ok(run.stdout.includes(`hosted serves ${FLOOR}`));
  assert.match(launcher().run, /npm publish "\.release\/packages\/\$archive" --ignore-scripts --access public --tag "\$tag" --provenance --registry=https:\/\/registry\.npmjs\.org\//, 'publish\'s flags, with the tag npm\'s dist-tags allow');
});

// npm's latest only moves forward. The launcher's latest is older than the held version here (the stub registry's default), or
// npm has no launcher at all: the held archive goes out as latest, as publish would have published it, and nothing is warned.
test('launcher-after-hosted, npm\'s latest older than the held version, or none: published under latest, with no warning', async () => {
  for (const latest of [undefined, '0.4.37', '0.4.38-beta.1', null]) {
    const [, run] = await publishRuns([{ hosted: '0.1.0-beta.67' }, { job: 'launcher', hosted: FLOOR, latest }]);
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(run.npm, ['publish .release/packages/c.tgz --ignore-scripts --access public --tag latest --provenance --registry=https://registry.npmjs.org/'], String(latest));
    assert.deepEqual(run.registryAsked, ['/-/package/@scope%2flauncher/dist-tags'], 'npm\'s dist-tags for the launcher, read once');
    assert.deepEqual(warnings(run.stdout), []);
    assert.equal(run.summary, '');
    assert.equal(run.receipts.c, 'passed');
  }
});

// beta.N held the launcher and its job failed; beta.N+1 then published its launcher as latest; a re-run of beta.N's job would
// have published the older launcher with --tag latest and moved latest back, so a fresh `npx @parcha/agentrun` got the older CLI.
test('launcher-after-hosted, npm\'s latest already newer (a re-run after a newer release): published under superseded with a warning, latest left alone', async () => {
  for (const latest of ['0.4.40', '0.5.0']) {
    const [, run] = await publishRuns([{ hosted: '0.1.0-beta.67' }, { job: 'launcher', hosted: FLOOR, latest }]);
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(run.npm, ['publish .release/packages/c.tgz --ignore-scripts --access public --tag superseded --provenance --registry=https://registry.npmjs.org/'], 'one publish, under superseded, and no dist-tag command');
    assert.deepEqual(publishes(run.events), ['publish c']);
    assert.deepEqual(run.events.filter(event => /^(wait|verified) /.test(event)), ['wait c', 'verified c'], 'verified on the registry as any publish is');
    assert.equal(run.receipts.c, 'passed');
    const line = `npm's latest @scope/launcher is ${latest}, newer than 0.4.38; 0.4.38 is published under the superseded tag so latest stays on ${latest}.`;
    assert.deepEqual(warnings(run.stdout), [line]);
    assert.ok(run.summary.includes(`- ${line}`), 'and in the step summary');
  }
});

test('launcher-after-hosted, npm\'s dist-tags unreadable: nothing is published and the job fails saying why', async () => {
  const [, run] = await publishRuns([{ hosted: '0.1.0-beta.67' }, { job: 'launcher', hosted: FLOOR, latest: 503 }]);
  assert.equal(run.status, 1);
  assert.deepEqual(run.npm, [], 'npm is never asked to publish');
  assert.deepEqual(publishes(run.events), []);
  assert.equal(run.registryAsked.length, 4, 'a few bounded tries');
  const why = /^npm's dist-tags for @scope\/launcher could not be read \(HTTP 503, after 4 tries\), so 0\.4\.38 was not published: without them it can't tell whether latest is newer\.$/m;
  assert.match(run.stderr, why);
  assert.ok(run.stdout.split('\n').some(line => line.startsWith('::error::') && why.test(line.slice('::error::'.length))), run.stdout);
  assert.match(run.summary, /could not be read \(HTTP 503, after 4 tries\)/);
});

test('the publish step itself is unchanged: every package goes out as latest, and npm\'s dist-tags are not read', async () => {
  const { status, stderr, npm, registryAsked } = await publish({ latest: '0.5.0' });
  assert.equal(status, 0, stderr);
  assert.deepEqual(npm, ['a', 'b', 'c'].map(pkg => `publish .release/packages/${pkg}.tgz --ignore-scripts --access public --tag latest --provenance --registry=https://registry.npmjs.org/`));
  assert.deepEqual(registryAsked, []);
});

test('launcher-after-hosted, already published (a re-run after it passed once): skipped, without asking hosted', async () => {
  const [, first, again] = await publishRuns([{ hosted: '0.1.0-beta.67' }, { job: 'launcher', hosted: FLOOR }, { job: 'launcher', hosted: '0.1.0-beta.67' }]);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(publishes(again.events), [], 'not published twice');
  assert.deepEqual(again.events, ['exists c'], 'the registry already holds its bytes (--allow-absent)');
  assert.deepEqual(again.asked, []);
  assert.ok(again.stdout.includes('Verified existing c'));
});

test('launcher-after-hosted, re-run after hosted repins: the second try publishes the launcher alone', async () => {
  const [publishRun, below, repinned] = await publishRuns([{ hosted: '0.1.0-beta.67' }, { job: 'launcher', hosted: '0.1.0-beta.67' }, { job: 'launcher', hosted: '0.1.0-beta.68' }]);
  assert.equal(publishRun.status, 0);
  assert.equal(below.status, 1);
  assert.equal(repinned.status, 0, repinned.stderr);
  assert.deepEqual(publishes(repinned.events), ['publish c']);
  assert.equal(repinned.receipts.c, 'passed');
});

test('launcher-after-hosted publishes nothing it is not handed, and stops on other bytes under the held version', async () => {
  const none = await publish({ job: 'launcher', HELD: '' });
  assert.equal(none.status, 1);
  assert.deepEqual(publishes(none.events), []);
  const [, mismatch] = await publishRuns([{ hosted: '0.1.0-beta.67' }, { job: 'launcher', MISMATCH: 'c' }]);
  assert.equal(mismatch.status, 1);
  assert.deepEqual(publishes(mismatch.events), []);
  assert.match(mismatch.stderr, /the registry check of c stopped it \(exit 1\)/);
});
