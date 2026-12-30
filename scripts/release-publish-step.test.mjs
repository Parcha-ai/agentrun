// The release workflow's publish step, run whole in a scratch directory: a stub npm that records each publish, a stub
// verify-published that answers as the registry would, and a publish set of three packages (c depends on a and b).
// c is the launcher: its manifest names the oldest hosted serve it needs, and the real check (scripts/hosted-serve-floor.mjs)
// reads hosted's version from a local server standing in for hosted's GET /v2/capabilities. The real dist-tag pick
// (scripts/publish-dist-tag.mjs) reads npm's dist-tags from the same local server, never from registry.npmjs.org.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { appendFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
// The publish job's steps that publish and verify, in order: GitHub runs each on its own and skips the rest once one fails. `step` is
// their scripts together, for the assertions about what they say.
const STEPS = ['Publish the release packages', 'Publish the launcher once npm lists its pins', 'Verify every package published against the registry'];
const steps = STEPS.map(name => {
  const stepAt = workflow.indexOf(`- name: ${name}\n`);
  const start = workflow.indexOf('run: |\n', stepAt) + 'run: |\n'.length;
  const lines = workflow.slice(start).split('\n');
  const end = lines.findIndex(line => line !== '' && !line.startsWith(' '.repeat(10)));
  assert.ok(stepAt > 0 && start > stepAt && end > 0, `release.yml has the step ${name}`);
  return lines.slice(0, end).map(line => line.replace(/^ {10}/, '')).join('\n');
});
const step = steps.join('\n');

// Stub verify-published: --allow-absent exits 3 (absent), 0 (EXISTING, or published by an earlier run: the same bytes are there)
// or 1 (MISMATCH: other bytes); --pins, the wait before the launcher's upload for the packages it pins, logs its start (`deps`) and
// passes once npm serves them: at once, a second later for a package in DEPS_LATE, or never for one in DEPS_NEVER (exit 1); --pins
// --self, the wait for the launcher and the packages it pins, logs its start and passes once they are served: at once, a second
// later for a package in PINS_LATE, never for one in PINS_NEVER (exit 1), or not within the real wait's budget (exit 4, its registry
// visibility timeout) for one in PINS_UNLISTED, every time, or in PINS_UNLISTED_ONCE, the first time only; a plain verification waits a little, so the waits can be seen to overlap, then passes unless the package is BAD. For a
// package in KILL_CHECK, --allow-absent first kills the check that runs it, so that check ends without saying what it found.
const verifier = `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const [, , , pkg, flag] = process.argv;
const has = name => (process.env[name] ?? '').split(' ').includes(pkg);
const log = event => appendFileSync('events.log', event + ' ' + pkg + '\\n');
if (flag === '--allow-absent') {
  if (has('KILL_CHECK')) process.kill(process.ppid, 'SIGKILL');
  if (has('EXISTING') || readFileSync('events.log', 'utf8').split('\\n').includes('publish ' + pkg)) { log('exists'); process.exit(0); }
  if (has('MISMATCH')) { log('mismatch'); process.exit(1); }
  process.exit(3);
}
if (flag === '--pins' && process.argv[5] === undefined) {
  log('deps');
  if (has('DEPS_NEVER')) { log('deps-never'); console.error('Registry never served the tarball of @scope/a@0.1.0-beta.99: HTTP 404'); process.exit(1); }
  setTimeout(() => { log('deps-served'); process.exit(0); }, has('DEPS_LATE') ? 1000 : 0);
} else if (flag === '--pins') {
  if (process.argv[5] !== '--self') { console.error('unexpected: ' + process.argv.slice(2).join(' ')); process.exit(2); }
  log('pins');
  if (has('PINS_NEVER')) { log('pins-never'); console.error('Registry packuments never listed @scope/a@0.1.0-beta.99 (full: HTTP 404)'); process.exit(1); }
  const first = readFileSync('events.log', 'utf8').split('\\n').filter(event => event === 'pins ' + pkg).length === 1;
  if (has('PINS_UNLISTED') || (has('PINS_UNLISTED_ONCE') && first)) { log('pins-unlisted'); console.error('registry visibility timeout after 20 minutes: Registry packuments never listed @scope/a@0.1.0-beta.99 (abbreviated)'); process.exit(4); }
  setTimeout(() => { log('pins-listed'); process.exit(0); }, has('PINS_LATE') ? 1000 : 0);
} else {
log('wait');
setTimeout(() => {
  log(has('BAD') ? 'failed' : 'verified');
  writeFileSync('.release/published-' + pkg + '.json', JSON.stringify({ status: has('BAD') ? 'failed' : 'passed' }));
  process.exit(has('BAD') ? 1 : 0);
}, 1000);
}
`;
// LAST_UPLOADS names the packages uploaded after the others, once npm accepted them all (release-preflight.mjs's lastUploads; none
// unless a run names one).
const preflight = `export const releasePackages = ['a', 'b', 'c'];
export const ownVersionPackages = ['c'];
export const lastUploads = (process.env.LAST_UPLOADS ?? '').split(' ').filter(Boolean);
`;
// The real check, run from the scratch directory as its root; the retries' waits are skipped, and each request is bounded by
// HOSTED_TIMEOUT_MS (milliseconds) when the run sets it, so a hosted that never answers is seen in a second, not in 40.
const hold = `import { main } from ${JSON.stringify(new URL('./hosted-serve-floor.mjs', import.meta.url).href)};
const timeoutMs = process.env.HOSTED_TIMEOUT_MS ? Number(process.env.HOSTED_TIMEOUT_MS) : undefined;
const { code, line } = await main(process.argv, { root: process.cwd(), wait: async () => {}, timeoutMs });
console.log(line);
process.exitCode = code;
`;
// The real dist-tag pick and read-back, run from the scratch directory as its root against the local server's dist-tags; waits
// skipped, on a clock of their own. A run
// that sets DIST_TAG_SAYS gets that on stdout instead, with exit 0, as a pick that names a tag it may not name would.
const distTag = registry => `import { main } from ${JSON.stringify(new URL('./publish-dist-tag.mjs', import.meta.url).href)};
if (process.env.DIST_TAG_SAYS !== undefined) { console.log(process.env.DIST_TAG_SAYS); process.exit(0); }
let clock = 0;
const { code, tag, line } = await main(process.argv, { root: process.cwd(), registry: ${JSON.stringify(registry)}, wait: async ms => { clock += ms; }, now: () => clock });
if (tag) console.log(tag);
console.error(line);
process.exitCode = code;
`;
// Stub of the launcher's wait for older releases' launchers (scripts/release-cut.mjs --wait-for-older-launchers --tag <tag>): logs it
// with its tag, fails for a run that sets OLDER_LAUNCHERS_FAIL, as a wait that can't read the runs would, and prints the tag to
// upload under: the one given, or for latest, superseded and the line saying why when NEWER_LAUNCHER names a newer release's launcher.
const cut = `import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const [flag, tagFlag, tag, ...rest] = process.argv.slice(2);
// --earlier-launcher-tag reads the earlier runs' output in this directory (attempts.log), as the real one reads the earlier attempts'
// publish logs; NO_RECORD stands for attempts that logged no record, EARLIER_FAIL for logs that can't be read.
if (flag === '--earlier-launcher-tag') {
  if (tagFlag !== '--package' || !tag || rest.length) { console.error('unexpected: ' + process.argv.slice(2).join(' ')); process.exit(2); }
  appendFileSync('events.log', 'earlier-tag ' + tag + '\\n');
  if (process.env.EARLIER_FAIL) { console.error('attempt 1\\'s publish log could not be read (500, after 3 tries)'); process.exit(1); }
  const found = process.env.NO_RECORD || !existsSync('attempts.log') ? [] : [...readFileSync('attempts.log', 'utf8').matchAll(new RegExp('The launcher ' + tag + ' went out under (latest|next|superseded)\\\\.', 'g'))];
  if (found.length) console.log(found.at(-1)[1]);
  process.exit(0);
}
if (flag !== '--wait-for-older-launchers' || tagFlag !== '--tag' || !tag || rest.length) { console.error('unexpected: ' + process.argv.slice(2).join(' ')); process.exit(2); }
appendFileSync('events.log', 'older-launchers ' + tag + '\\n');
console.error('No release before this one has a launcher to upload.');
if (process.env.OLDER_LAUNCHERS_FAIL) { console.error('the release runs could not be read'); process.exit(1); }
console.log(tag === 'latest' && process.env.NEWER_LAUNCHER ? 'superseded\\nA newer release uploaded its launcher before this one: ' + process.env.NEWER_LAUNCHER + '. This launcher goes out under the superseded tag, so latest never moves back to it.' : tag);
`;
// Stub of the listing-lag measurement (scripts/release-listing-lag.mjs): logs that it ran, with the packages whose uploads the
// publish steps recorded, in order, and prints a line for the step summary; LAG_FAIL makes it fail, as a crash would.
const lag = `import { appendFileSync, readFileSync } from 'node:fs';
const uploaded = readFileSync('.release/publish/uploaded', 'utf8').split('\\n').filter(Boolean);
if (!uploaded.every(line => /^[a-c] \\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z$/.test(line))) { console.error('bad upload line'); process.exit(2); }
appendFileSync('events.log', 'listing-lag ' + uploaded.map(line => line.split(' ')[0]).join(',') + '\\n');
if (process.env.LAG_FAIL) process.exit(1);
console.log('| lag table |');
`;
const LAG_LINE = '| lag table |\n';
// Stub of release-latest-lag.mjs: logs its read to events.log, prints the move when LATEST_LAGS names it, exits 1 for LATEST_LAGS_UNREAD.
const latestLag = `import { appendFileSync } from 'node:fs';
const directory = process.argv[2];
appendFileSync('events.log', 'latest-lag ' + directory + '\\n');
if (directory === process.env.LATEST_LAGS_UNREAD) process.exit(1);
if ((process.env.LATEST_LAGS ?? '').split(' ').includes(directory)) console.log('@scope/' + directory + '@0.1.0-beta.99');
`;
// Stub of the timed dist-tag move (scripts/release-tag-move.mjs --package <directory>): logs it with its package and prints a line
// for the step summary; MOVE_FAIL makes it fail, as a move it could not measure does.
const move = `import { appendFileSync } from 'node:fs';
const [flag, pkg, ...rest] = process.argv.slice(2);
if (flag !== '--package' || !pkg || rest.length) { console.error('unexpected: ' + process.argv.slice(2).join(' ')); process.exit(2); }
appendFileSync('events.log', 'tag-move ' + pkg + '\\n');
if (process.env.MOVE_FAIL) process.exit(1);
console.log('| tag move |');
`;
const MOVE_LINE = '| tag move |\n';
const FLOOR = '0.1.0-beta.68';
// The real archive check (scripts/release-prebuilt.mjs --check-archive), run from the scratch directory as its root.
const archiveCheck = `import { execFileSync } from 'node:child_process';
try { execFileSync(process.execPath, [${JSON.stringify(fileURLToPath(new URL('./release-prebuilt.mjs', import.meta.url)))}, ...process.argv.slice(2)], { stdio: 'inherit' }); }
catch (error) { process.exitCode = error.status ?? 1; }
`;
const manifests = { a: { name: '@scope/a', version: '0.1.0-beta.99' }, b: { name: '@scope/b', version: '0.1.0-beta.99' }, c: { name: '@scope/launcher', version: '0.4.38', agentrun: { hostedServeFloor: FLOOR } } };
// The release packages each manifest pins, unless a run names its own: b pins a, as serve pins the other release packages, and the
// launcher pins b, as it pins serve. The real scripts/release-pins.mjs reads them, with the plan, from the scratch directory.
const PINS = { a: [], b: ['a'], c: ['b'] };
const manifest = (directory, pins, extra = {}) => ({ ...manifests[directory], ...extra, dependencies: Object.fromEntries(pins[directory].map(each => [manifests[each].name, manifests[each].version])) });
// npm's dist-tags for each package unless a run names its own: older than every version this release publishes.
const DIST_TAGS = { '@scope/a': { latest: '0.1.0-beta.98' }, '@scope/b': { latest: '0.1.0-beta.98' }, '@scope/launcher': { latest: '0.4.37', next: '0.4.37' } };
const REGISTRY = '--registry=https://registry.npmjs.org/';
const published = (pkg, tag) => `publish .release/packages/${pkg}.tgz --ignore-scripts --access public --tag ${tag} --provenance ${REGISTRY}`;
// The launcher goes up under the holding tag (release-<run id>, release-local here), then its own tag moves to it and the holding tag goes.
// The run's own id names the holding tag: set here, as a runner sets it, so the tests read the same tag on a runner and off one.
const RUN_ID = '4242';
const HOLD = `release-${RUN_ID}`;
const moved = tag => `dist-tag add @scope/launcher@0.4.38 ${tag} ${REGISTRY}`;
const UNHELD = `dist-tag rm @scope/launcher ${HOLD} ${REGISTRY}`;
const launched = tag => [published('c', HOLD), moved(tag), UNHELD];

// Each run of `runs` is the step again in the same directory, as "Re-run failed jobs" runs it against the same registry: `pins`,
// what each package pins over PINS; `pinsUnread`, a release-pins.mjs that fails, as one that can't read the plan would; its env,
// `hosted`, what hosted's capabilities answer (a serve version; a status with no version; or 'hang', no answer at all); and
// `floor`, the launcher manifest's hostedServeFloor for this run (FLOOR when not named); and `distTags`, npm's dist-tags by
// package name over DIST_TAGS (an object of tags, or a status with no body).
// Every result's events are its own (each dist-tags read among them, as `dist-tags <directory>`), and so are its outputs
// (GITHUB_OUTPUT, as name => value), its step summary, its npm command lines and the dist-tags paths it read.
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
      const path = request.url.slice(prefix.length);
      registryAsked.push(path);
      const name = decodeURIComponent(path.slice('/-/package/'.length, -'/dist-tags'.length));
      const directory = Object.keys(manifests).find(key => manifests[key].name === name);
      appendFileSync(join(dir, 'events.log'), `dist-tags ${directory ?? name}\n`);
      // npm moves the tag a publish or a dist-tag add names to its version, as each lands (the stub npm logs `tagged <directory>
      // <tag>`), and drops one a dist-tag rm names (`untagged <directory> <tag>`); a
      // run's `landed` is npm's dist-tags once the release's publishes have landed, as an older launcher uploaded after this one.
      // A package npm had no dist-tags for (a status) has them once it is published.
      let tags = { ...DIST_TAGS, ...current.distTags }[name];
      if (directory) {
        for (const line of readFileSync(join(dir, 'events.log'), 'utf8').split('\n')) {
          const [event, pkg, tag] = line.split(' ');
          if (event === 'tagged' && pkg === directory) tags = { ...(typeof tags === 'object' ? tags : {}), [tag]: manifests[directory].version };
          if (event === 'untagged' && pkg === directory && typeof tags === 'object') tags = Object.fromEntries(Object.entries(tags).filter(([name]) => name !== tag));
        }
        if (current.landed?.[name] && readFileSync(join(dir, 'events.log'), 'utf8').split('\n').includes(`publish ${directory}`)) tags = { ...tags, ...current.landed[name] };
      }
      if (tags === undefined || typeof tags === 'number') { response.writeHead(tags ?? 404, { connection: 'close' }); response.end(); return; }
      response.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      response.end(JSON.stringify(tags));
      return;
    }
    asked.push(request.url.slice(prefix.length));
    const { hosted = FLOOR } = current;
    if (hosted === 'hang') return;
    if (typeof hosted === 'number') { response.writeHead(hosted, { connection: 'close' }); response.end(); return; }
    response.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
    response.end(JSON.stringify({ contract: 'agentrun.v2/0', server: { name: '@parcha/agentrun-serve', version: hosted } }));
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  try {
    await mkdir(join(dir, 'scripts'));
    await mkdir(join(dir, 'bin'));
    await mkdir(join(dir, '.release'));
    for (const directory of Object.keys(manifests)) await mkdir(join(dir, 'packages', directory), { recursive: true });
    await writeFile(join(dir, 'scripts/release-preflight.mjs'), preflight);
    await writeFile(join(dir, 'scripts/verify-published.mjs'), verifier);
    await writeFile(join(dir, 'scripts/hosted-serve-floor.mjs'), hold);
    await writeFile(join(dir, 'scripts/publish-dist-tag.mjs'), distTag(`http://127.0.0.1:${server.address().port}${prefix}/`));
    await writeFile(join(dir, 'scripts/release-cut.mjs'), cut);
    await writeFile(join(dir, 'scripts/release-listing-lag.mjs'), lag);
    await writeFile(join(dir, 'scripts/release-tag-move.mjs'), move);
    await writeFile(join(dir, 'scripts/release-latest-lag.mjs'), latestLag);
    await writeFile(join(dir, 'scripts/release-prebuilt.mjs'), archiveCheck);
    // The real pin reading, which reads the plan and the manifests of the scratch directory, its root.
    for (const script of ['release-pins.mjs', 'is-main.mjs']) await writeFile(join(dir, 'scripts', script), readFileSync(new URL(`./${script}`, import.meta.url), 'utf8'));
    // The real retry around npm publish, which runs the stub npm below.
    await writeFile(join(dir, 'scripts/npm-publish-signed.sh'), readFileSync(new URL('./npm-publish-signed.sh', import.meta.url), 'utf8'));
    // The archives, and the receipt and the plan that name each one's sha256, as the verify job leaves them.
    await mkdir(join(dir, '.release/packages'));
    const archives = [];
    for (const directory of ['a', 'b', 'c']) {
      const bytes = `the verified archive of ${directory}\n`;
      await writeFile(join(dir, '.release/packages', `${directory}.tgz`), bytes);
      archives.push({ directory, name: manifests[directory].name, version: manifests[directory].version, filename: `${directory}.tgz`, sha256: createHash('sha256').update(bytes).digest('hex') });
    }
    await writeFile(join(dir, '.release/verification.json'), JSON.stringify({ status: 'passed', packages: archives.map(({ directory, ...entry }) => entry) }));
    await writeFile(join(dir, '.release/release-plan.json'), JSON.stringify({ packages: archives }));
    // Stub npm: records every command line, and each publish as it starts and, a moment later, as it ends, so publishes that
    // overlap can be seen to; a package named in PUBLISH_FAILS is refused, as npm refuses a publish it cannot complete. A dist-tag
    // add or rm is logged as `tagged <directory> <tag>` or `untagged <directory> <tag>` (the fake registry's dist-tags follow
    // them); an add for a package named in MOVE_REFUSED, or an rm for one in UNHOLD_REFUSED, is refused, as npm refuses a dist-tag it
    // does not allow.
    await writeFile(join(dir, 'bin/npm'), '#!/bin/sh\necho "$*" >> npm.log\nif [ "$1" = dist-tag ]; then spec="$3"; name="${spec%@*}"; [ "$2" = rm ] && name="$3"; for d in packages/*; do grep -q "\\"name\\":\\"$name\\"" "$d/package.json" && pkg="${d#packages/}"; done; case " $MOVE_REFUSED " in *" $pkg "*) [ "$2" = add ] && { echo "npm error code E403" >&2; exit 1; };; esac; case " $UNHOLD_REFUSED " in *" $pkg "*) [ "$2" = rm ] && { echo "npm error code E403" >&2; exit 1; };; esac; if [ "$2" = add ]; then echo "tagged $pkg $4" >> events.log; else echo "untagged $pkg $4" >> events.log; fi; exit 0; fi\nfor arg; do case "$arg" in .release/packages/*) pkg=$(echo "${arg#.release/packages/}" | sed "s/\\.tgz$//"); echo "publish-start $pkg" >> events.log; sleep 0.3; case " $PUBLISH_FAILS " in *" $pkg "*) echo "publish-failed $pkg" >> events.log; exit 1;; esac; echo "publish $pkg" >> events.log;; esac; done\nprev=; for arg; do [ "$prev" = --tag ] && [ -n "$pkg" ] && echo "tagged $pkg $arg" >> events.log; prev="$arg"; done\n');
    await chmod(join(dir, 'bin/npm'), 0o755);
    await writeFile(join(dir, 'events.log'), '');
    await writeFile(join(dir, 'npm.log'), '');
    const results = [];
    let seen = 0;
    let seenNpm = 0;
    for (const run of runs) {
      current = run;
      asked.length = 0;
      registryAsked.length = 0;
      const { hosted, floor = FLOOR, distTags, landed, tampered, pins = {}, pinsUnread, ...env } = run;
      if (tampered) await writeFile(join(dir, '.release/packages', `${tampered}.tgz`), 'other bytes\n');
      for (const directory of ['a', 'b']) await writeFile(join(dir, 'packages', directory, 'package.json'), JSON.stringify(manifest(directory, { ...PINS, ...pins })));
      await writeFile(join(dir, 'packages/c/package.json'), JSON.stringify(manifest('c', { ...PINS, ...pins }, { agentrun: { hostedServeFloor: floor } })));
      await writeFile(join(dir, 'scripts/release-pins.mjs'), pinsUnread ? "console.error('the release plan lists no packages'); process.exit(1);\n" : readFileSync(new URL('./release-pins.mjs', import.meta.url), 'utf8'));
      const output = join(dir, 'github-output');
      const summary = join(dir, 'step-summary');
      await writeFile(output, '');
      await writeFile(summary, '');
      const result = { status: 0, stdout: '', stderr: '' };
      for (const script of steps) {
        const ran = await exec('bash', ['-e', '-c', script], { cwd: dir, env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, RELEASE_TAG: 'v0.1.0-beta.99',
        HOSTED_CAPABILITIES_URL: `http://127.0.0.1:${server.address().port}${prefix}/v2/capabilities`, AGENTRUN_TELEMETRY: '0', GITHUB_RUN_ID: RUN_ID, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary, ...env } })
          .then(out => ({ status: 0, ...out }), error => ({ status: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }));
        Object.assign(result, { status: ran.status, stdout: result.stdout + ran.stdout, stderr: result.stderr + ran.stderr });
        if (ran.status !== 0) break;
      }
      const receipt = async directory => { try { return JSON.parse(await readFile(join(dir, `.release/published-${directory}.json`), 'utf8')).status; } catch { return undefined; } };
      const events = (await readFile(join(dir, 'events.log'), 'utf8')).trim().split('\n').filter(Boolean);
      const npm = (await readFile(join(dir, 'npm.log'), 'utf8')).trim().split('\n').filter(Boolean);
      const outputs = Object.fromEntries((await readFile(output, 'utf8')).split('\n').filter(Boolean).map(line => line.split(/=(.*)/s).slice(0, 2)));
      // `summary` is what the steps warned in the step summary; the listing-lag table, always there once the verification ran, is apart.
      const said = await readFile(summary, 'utf8');
      results.push({ ...result, events: events.slice(seen), asked: [...asked], registryAsked: [...registryAsked], npm: npm.slice(seenNpm), outputs, summary: said.replace(LAG_LINE, '').replace(MOVE_LINE, ''), lagTable: said.includes(LAG_LINE), moveTimed: said.includes(MOVE_LINE),
        receipts: { a: await receipt('a'), b: await receipt('b'), c: await receipt('c') } });
      seen = events.length;
      seenNpm = npm.length;
      // What a re-run reads of the earlier attempts' logs (release-cut.mjs --earlier-launcher-tag).
      appendFileSync(join(dir, 'attempts.log'), result.stdout);
    }
    return results;
  } finally {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    await rm(dir, { recursive: true, force: true });
  }
}
const publish = async env => (await publishRuns([env]))[0];

const publishes = events => events.filter(event => /^publish(-failed)? /.test(event)).sort();
// The packages of each listing-lag measurement, in the order their uploads were recorded.
const lagged = events => events.filter(event => event.startsWith('listing-lag ')).map(event => event.slice('listing-lag '.length).split(','));
const sorted = lines => [...lines].sort();

// Every package is checked, then every package is published at once, then every package published waits for the registry and is
// verified at once.
test('every package is checked, then published at once, then every published package waits for the registry together', async () => {
  const { status, stderr, events } = await publish({});
  assert.equal(status, 0, stderr);
  assert.deepEqual(publishes(events), ['publish a', 'publish b', 'publish c']);
  const starts = ['a', 'b'].map(pkg => events.indexOf(`publish-start ${pkg}`));
  const ends = ['a', 'b'].map(pkg => events.indexOf(`publish ${pkg}`));
  assert.ok(Math.max(...starts) < Math.min(...ends), `the publishes overlap: ${events.join(', ')}`);
  assert.ok(['a', 'b', 'c'].every(pkg => events.indexOf(`dist-tags ${pkg}`) < Math.min(...starts, events.indexOf('pins c'))), 'every check ends before any publish starts');
  assert.deepEqual(events.filter(event => /^(wait|verified) /.test(event)).sort(), ['verified a', 'verified b', 'verified c', 'wait a', 'wait b', 'wait c']);
  assert.ok(Math.max(...ends) < events.indexOf('wait a'), 'verification starts once every publish ended');
  assert.ok(events.indexOf('wait c') < events.indexOf('verified a'), 'the waits overlap');
});

// npm does not check dependencies at publish. beta.81's step waited, one layer after another, for npm to list the packages each
// package pins: 18 of its 20 minutes. Only the launcher waits now: beta.84 published it at once, npm listed it at 10:49:33Z, minutes
// before the serve it pins, and `npx @parcha/agentrun` failed with ETARGET (notarget) until serve was listed.
// The launcher goes up under a holding tag nobody installs from, and its own tag moves to it once npm lists and serves it and its
// pins: a moved tag shows in about 6 s (beta.136, beta.137). When npm accepted every other upload it goes up at once, so npm lists
// it while it lists serve: beta.498 to beta.515 spent 1:36 to 5:36 after serve's listing on the launcher's own. Until serve is listed,
// its exact version fails with ETARGET (beta.151, `npx @parcha/agentrun@0.4.119` at 13:31:15Z); latest never names it before then.
test('only the launcher waits for the registry: it goes up under the holding tag right after the others, and its tag moves once npm serves it and the packages it pins', async () => {
  const { status, stderr, events, npm } = await publish({ DEPS_LATE: 'c', PINS_LATE: 'c' });
  assert.equal(status, 0, stderr);
  assert.deepEqual(events.filter(event => /^(deps|pins)/.test(event)), ['pins c', 'pins-listed c'], 'no package waits for its pins before its upload');
  assert.ok(Math.max(events.indexOf('publish a'), events.indexOf('publish b')) < events.indexOf('publish-start c'), `the others go up first: ${events.join(', ')}`);
  assert.ok(events.indexOf(`tagged c ${HOLD}`) < events.indexOf('pins c'), 'under the holding tag, before its wait');
  assert.deepEqual(publishes(events), ['publish a', 'publish b', 'publish c']);
  assert.deepEqual(events.filter(event => /^verified /.test(event)).sort(), ['verified a', 'verified b', 'verified c']);
  assert.ok(events.indexOf('pins-listed c') < events.indexOf('older-launchers latest') && events.indexOf('older-launchers latest') < events.indexOf('tagged c latest'), `then it waits for the older releases' launchers, then its tag moves: ${events.join(', ')}`);
  assert.ok(events.indexOf('tagged c latest') < events.indexOf(`untagged c ${HOLD}`) && events.indexOf(`untagged c ${HOLD}`) < events.indexOf('wait c'), 'then the holding tag goes, before the verification');
  assert.deepEqual(npm.filter(line => line.startsWith('dist-tag ')), [moved('latest'), UNHELD], 'one move and one removal');
  assert.deepEqual(npm.filter(line => line.includes('.release/packages/c.tgz')), [published('c', HOLD)], 'one upload of the launcher, under the holding tag');
});

test('with the launcher on latest, each package published as latest moves there when latest, read just before, lags; a refused move only warns', async () => {
  const lags = run => run.events.slice(run.events.findIndex(event => event.startsWith('tagged c '))).filter(event => /^(latest-lag |tagged [ab] |untagged )/.test(event));
  const lagging = await publish({ LATEST_LAGS: 'a' });
  assert.equal(lagging.status, 0, lagging.stderr);
  assert.deepEqual(lags(lagging), ['latest-lag a', 'tagged a latest', 'latest-lag b', 'untagged c release-4242'], 'after the launcher\'s move, not the launcher');
  const refused = await publish({ LATEST_LAGS: 'a', MOVE_REFUSED: 'a', LATEST_LAGS_UNREAD: 'b' });
  assert.equal(refused.status, 0, refused.stderr);
  assert.match(refused.stdout + refused.stderr, /::warning::npm refused moving latest to @scope\/a@0\.1\.0-beta\.99/);
  assert.match(refused.stdout + refused.stderr, /::warning::npm's latest could not be read for b; it keeps its own\./);
  assert.deepEqual(lags(await publish({ distTags: { '@scope/a': { latest: '0.1.0-beta.100' } } })).filter(line => line.startsWith('latest-lag')), ['latest-lag b'], 'not a package that went out under superseded');
  assert.deepEqual([lags(await publish({ NEWER_LAUNCHER: 'v0.1.0-beta.100 (run 100)', LATEST_LAGS: 'a' })), (await publishRuns([{ NEWER_LAUNCHER: 'v0.1.0-beta.100 (run 100)', PUBLISH_FAILS: 'b' }, { LATEST_LAGS: 'b' }]))[1].events.filter(event => event.startsWith('latest-lag'))], [['untagged c release-4242'], []], 'nothing moves while the launcher stays off latest, gone out on this attempt or an earlier one');
});

// The listing lag is measured from the time each upload ended, so the step records it as npm accepts each one, the launcher's too;
// the measurement runs once every package was waited for, and only measures.
test('each upload npm accepted is recorded with its time, and the lag is measured once every package was verified, into the summary', async () => {
  const { status, stderr, events, summary, lagTable } = await publish({ LAST_UPLOADS: 'b' });
  assert.equal(status, 0, stderr);
  const [lags, ...more] = lagged(events);
  assert.deepEqual(more, []);
  assert.deepEqual(lags, ['a', 'b', 'c'], 'the others, then the last upload, then the launcher');
  const at = events.findIndex(event => event.startsWith('listing-lag '));
  assert.ok(['a', 'b', 'c'].every(pkg => events.indexOf(`verified ${pkg}`) < at), events.join(', '));
  assert.equal(lagTable, true);
  assert.equal(summary, '', 'nothing else is said');
  const refused = await publish({ PUBLISH_FAILS: 'a', BAD: 'b' });
  assert.equal(refused.status, 1);
  assert.deepEqual(lagged(refused.events).map(lags => lags.sort()), [['b', 'c']], 'a refused upload is not recorded, and a failed verification still gets its lags');
  const crashed = await publish({ LAG_FAIL: '1' });
  assert.equal(crashed.status, 0, 'a measurement that fails does not fail the release');
  assert.match(crashed.stdout, /::warning::npm's listing lag could not be measured\./);
});

// A launcher could go out under a tag nobody installs from and become latest with one `npm dist-tag add`, if npm shows a moved tag
// fast. Each release times one move on the launcher it uploaded, after its latest was read back, and that only measures.
test('the launcher this attempt uploaded gets one timed dist-tag move, after its latest is read back; it never fails the release', async () => {
  const { status, stderr, events, summary, moveTimed } = await publish({});
  assert.equal(status, 0, stderr);
  assert.deepEqual(events.filter(event => event.startsWith('tag-move ')), ['tag-move c'], 'the launcher alone');
  assert.ok(events.indexOf('verified c') < events.indexOf('tag-move c') && events.lastIndexOf('dist-tags c') < events.indexOf('tag-move c'), `after the verification and latest's read-back: ${events.join(', ')}`);
  assert.ok(events.indexOf('tag-move c') < events.findIndex(event => event.startsWith('listing-lag ')), 'before the listing lags');
  assert.equal(moveTimed, true);
  assert.equal(summary, '');
  const crashed = await publish({ MOVE_FAIL: '1' });
  assert.equal(crashed.status, 0, 'a move it could not measure does not fail the release');
  assert.match(crashed.stdout, /::warning::npm's dist-tag move could not be measured for c\./);
  const held = await publish({ PINS_NEVER: 'c' });
  assert.deepEqual(held.events.filter(event => event.startsWith('tag-move ')), [], 'a launcher whose tag never moved is not timed');
  const [first, again] = await publishRuns([{}, {}]);
  assert.deepEqual(first.events.filter(event => event.startsWith('tag-move ')), ['tag-move c']);
  assert.deepEqual(again.events.filter(event => event.startsWith('tag-move ')), [], 'a re-run that found the launcher on npm already moves nothing');
});

test('a re-run measures only its own uploads: what an earlier attempt uploaded is not measured again', async () => {
  const [first, again] = await publishRuns([{ PUBLISH_FAILS: 'a' }, {}]);
  assert.equal(first.status, 1);
  assert.deepEqual(lagged(first.events).map(lags => lags.sort()), [['b', 'c']]);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(again.events.filter(event => event.startsWith('listing-lag ')), ['listing-lag a'], 'the re-run uploaded a alone');
});

test('pins npm never lists hold the launcher tag back as a refused publish: it stays under the holding tag, the others are published and verified, and the step fails naming it', async () => {
  const { status, stdout, stderr, events, npm, receipts } = await publish({ PINS_NEVER: 'c' });
  assert.equal(status, 1);
  assert.ok(events.includes('pins-never c') && events.includes(`tagged c ${HOLD}`), 'the launcher went up under the holding tag');
  assert.equal(events.filter(event => event === 'pins c').length, 1, 'a failure other than registry visibility gets no second wait');
  assert.doesNotMatch(stdout, /waiting once more/);
  assert.deepEqual(npm.filter(line => /\bdist-tag\b/.test(line)), [], 'its tag never moves, and the holding tag stays for a re-run');
  assert.deepEqual(receipts, { a: 'passed', b: 'passed', c: undefined });
  assert.match(stdout, /never listed @scope\/a@0\.1\.0-beta\.99/, 'its log says which pin npm never listed');
  assert.match(stderr, /npm refused publishing c; every package published was verified/);
});

// beta.1046 and beta.1053: npm accepted every upload and listed one pin more than 20 minutes later, after the launcher's wait gave up;
// the verification that followed found every version listed. A wait that ends on registry visibility gets one more budget.
test('a launcher wait that ends on registry visibility waits once more: npm listing the pins then moves its tag, and the release passes', async () => {
  const { status, stdout, stderr, events, npm, receipts } = await publish({ PINS_UNLISTED_ONCE: 'c' });
  assert.equal(status, 0, stderr);
  assert.deepEqual(events.filter(event => /^pins(-unlisted|-listed)? c$/.test(event)), ['pins c', 'pins-unlisted c', 'pins c', 'pins-listed c']);
  assert.match(stdout, /^npm does not list every release package c needs after one wait; waiting once more\.$/m);
  assert.ok(npm.includes(moved('latest')) && npm.includes(UNHELD), npm.join('\n'));
  assert.ok(stdout.includes('The launcher c went out under latest.'), stdout);
  assert.deepEqual(receipts, { a: 'passed', b: 'passed', c: 'passed' });
});

test('pins npm does not list within two waits hold the launcher back as a visibility timeout, not a refusal: the others are verified, and the step fails naming it', async () => {
  const { status, stdout, stderr, events, npm, receipts } = await publish({ PINS_UNLISTED: 'c' });
  assert.equal(status, 1);
  assert.equal(events.filter(event => event === 'pins-unlisted c').length, 2, 'two waits, no third');
  assert.ok(events.includes(`tagged c ${HOLD}`), 'the launcher went up under the holding tag');
  assert.deepEqual(npm.filter(line => /\bdist-tag\b/.test(line)), [], 'its tag never moves, and the holding tag stays for a re-run');
  assert.deepEqual(receipts, { a: 'passed', b: 'passed', c: undefined });
  assert.match(stdout, /registry visibility timeout after 20 minutes: Registry packuments never listed @scope\/a@0\.1\.0-beta\.99/, 'its log names the version');
  assert.match(stderr, /^registry visibility timeout: npm accepted c but did not list every release package it needs within two waits, so its tag did not move/m);
  assert.doesNotMatch(stderr, /npm refused/);
});

test('a visibility timeout is reported beside a refused upload, and both fail the step', async () => {
  const { status, stderr } = await publish({ PINS_UNLISTED: 'c', PUBLISH_FAILS: 'a' });
  assert.equal(status, 1);
  assert.match(stderr, /registry visibility timeout: npm accepted c /);
  assert.match(stderr, /npm refused publishing a; every package published was verified/);
});

// After a refused upload a pin may never come, so the launcher goes up only once npm serves what it pins: a launcher on npm whose
// pin never comes would fail its exact version for good.
test('after a refused upload the launcher waits for npm to serve its pins before it goes up, under the holding tag, then its tag moves as before', async () => {
  const { status, stderr, events, npm, receipts } = await publish({ PUBLISH_FAILS: 'a', DEPS_LATE: 'c' });
  assert.equal(status, 1);
  assert.match(stderr, /npm refused publishing a; every package published was verified/);
  assert.deepEqual(events.filter(event => /^(deps|pins)/.test(event)), ['deps c', 'deps-served c', 'pins c', 'pins-listed c'], events.join(', '));
  assert.ok(events.indexOf('deps-served c') < events.indexOf('publish-start c'), `the launcher goes up once npm serves its pins: ${events.join(', ')}`);
  assert.deepEqual(npm.filter(line => line.includes('.release/packages/c.tgz')), [published('c', HOLD)], 'one upload of the launcher, under the holding tag');
  assert.deepEqual(npm.filter(line => line.startsWith('dist-tag ')), [moved('latest'), UNHELD]);
  assert.deepEqual(receipts, { a: undefined, b: 'passed', c: 'passed' });
});

test('after a refused upload, pins npm never serves keep the launcher from going up at all: nothing installs its exact version, the others are verified, and the step fails naming both', async () => {
  const { status, stdout, stderr, events, npm, receipts } = await publish({ PUBLISH_FAILS: 'a', DEPS_NEVER: 'c' });
  assert.equal(status, 1);
  assert.ok(events.includes('deps-never c'), 'it waited for its pins');
  assert.ok(!events.includes('publish-start c') && !events.includes('pins c'), `the launcher never went up: ${events.join(', ')}`);
  assert.deepEqual(npm.filter(line => line.includes('.release/packages/c.tgz') || /\bdist-tag\b/.test(line)), [], 'no upload of it and no tag moved');
  assert.deepEqual(receipts, { a: undefined, b: 'passed', c: undefined });
  assert.match(stdout, /never served the tarball of @scope\/a@0\.1\.0-beta\.99/, 'its log says which pin npm never served');
  assert.match(stderr, /npm refused publishing a c; every package published was verified/);
});

test('with every other upload accepted, the launcher never waits for its pins before it goes up', async () => {
  const { status, stderr, events } = await publish({ DEPS_NEVER: 'c' });
  assert.equal(status, 0, stderr);
  assert.ok(!events.some(event => event.startsWith('deps')), `no wait before the upload: ${events.join(', ')}`);
  assert.ok(events.includes('publish c') && events.includes('tagged c latest'), events.join(', '));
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

test('an archive that is not the one the release verified stops the release: nothing is published, and the step fails naming it', async () => {
  const { status, stderr, events, npm } = await publish({ tampered: 'b' });
  assert.notEqual(status, 0);
  assert.deepEqual(publishes(events), []);
  assert.deepEqual(npm, [], 'npm is never asked');
  assert.match(stderr, /the archive check of b stopped the release: The archive of @scope\/b, b\.tgz, is not the one the release verified: sha256 [0-9a-f]{64}, verified [0-9a-f]{64}, planned [0-9a-f]{64}; nothing was published/);
});
test('a version already published with other bytes is never published over, and nothing is published', async () => {
  const { status, stderr, events, npm, receipts } = await publish({ MISMATCH: 'b' });
  assert.equal(status, 1);
  assert.ok(events.includes('mismatch b'), 'b is refused, not republished');
  assert.deepEqual(npm, [], 'a check that stops holds back every package, not only the ones after it');
  assert.deepEqual(receipts, { a: undefined, b: undefined, c: undefined });
  assert.match(stderr, /the registry check of b stopped the release \(exit 1\); nothing was published/);
});

test('a publish npm refuses does not hold back the others: every package published is verified, and the step fails naming it', async () => {
  const { status, stderr, events, receipts } = await publish({ PUBLISH_FAILS: 'b' });
  assert.equal(status, 1);
  assert.match(stderr, /npm refused publishing b; every package published was verified/);
  assert.deepEqual(publishes(events), ['publish a', 'publish c', 'publish-failed b']);
  assert.ok(events.includes('verified a') && events.includes('verified c'), 'a and c, live, are verified');
  assert.deepEqual(receipts, { a: 'passed', b: undefined, c: 'passed' }, 'each receipt says what the registry holds; nothing claims b');
});


test('a check that ends without saying what it found stops the release, though an earlier run of the step said to publish it', async () => {
  const [first, again] = await publishRuns([{ PUBLISH_FAILS: 'b' }, { KILL_CHECK: 'b' }]);
  assert.equal(first.status, 1);
  assert.equal(again.status, 1);
  assert.deepEqual(again.npm, [], 'b is not published on what the earlier run found');
  assert.match(again.stderr, /the checks of b did not finish; nothing was published/);
});

// The launcher (c) calls hosted routes that a serve older than its floor answers 404. While hosted runs such a serve, or its
// version can't be read, the publish step still publishes the launcher, from the same archive with the same flags, but at the
// `next` dist-tag: `latest` never names a CLI hosted can't serve, and staging can install the exact version. The workflow publishes
// as a trusted publisher and never moves `latest` itself, so an npm owner moves `latest` once hosted serves the floor; the line
// says how.
const warnings = stdout => stdout.split('\n').filter(line => line.startsWith('::warning::')).map(line => line.slice('::warning::'.length));
const DIST_TAG = 'npm dist-tag add @scope/launcher@0.4.38 latest';

test('the step reads hosted\'s capabilities from the URL the workflow names, api.agentrun.ai', () => {
  const stepAt = workflow.indexOf(`- name: ${STEPS[0]}\n`);
  const block = workflow.slice(stepAt, workflow.indexOf('run: |\n', stepAt));
  assert.match(block, /\n {8}env:\n {10}HOSTED_CAPABILITIES_URL: https:\/\/api\.agentrun\.ai\/v2\/capabilities\n/);
  assert.match(step, /node scripts\/hosted-serve-floor\.mjs --package "\$package" --hosted "\$HOSTED_CAPABILITIES_URL"/);
});

const unreachable = async () => {
  // A port nothing listens on: one a server just let go.
  const spare = createServer();
  await new Promise(done => spare.listen(0, '127.0.0.1', done));
  const { port } = spare.address();
  await new Promise(done => spare.close(done));
  return `http://127.0.0.1:${port}/v2/capabilities`;
};

// Each way hosted can fail the floor: what hosted answers, how many requests that takes, and how the line says it.
const below = {
  'hosted answers 404, as prod does before it serves capabilities': [{ hosted: 404 }, 4, /hosted's serve version could not be read from http:\/\/127\.0\.0\.1:\d+\/[0-9a-f-]+\/v2\/capabilities \(HTTP 404, after 4 tries\)/],
  'hosted serves a version below the floor': [{ hosted: '0.1.0-beta.67' }, 1, /hosted serves 0\.1\.0-beta\.67 \(http:\/\/127\.0\.0\.1:\d+\/[0-9a-f-]+\/v2\/capabilities\), older than 0\.1\.0-beta\.68/],
  'hosted answers 503': [{ hosted: 503 }, 4, /could not be read from \S+ \(HTTP 503, after 4 tries\)/],
  'hosted never answers': [{ hosted: 'hang', HOSTED_TIMEOUT_MS: '200' }, 4, /could not be read from \S+ \(no answer in 0\.2 s, after 4 tries\)/],
};
for (const [what, [run, tries, answer]] of Object.entries(below)) {
  test(`${what}: the launcher is published at next, never latest, the rest as latest, and the step passes with one warning that names the dist-tag command`, async () => {
    const { status, stdout, stderr, events, receipts, asked, npm, outputs, summary } = await publish(run);
    assert.equal(status, 0, stderr);
    assert.deepEqual(sorted(npm), sorted([published('a', 'latest'), published('b', 'latest'), ...launched('next')]), 'the launcher\'s archive with the same flags, at next');
    assert.ok(!npm.some(line => line.includes('c.tgz') && line.includes('--tag latest')), 'latest is never given the launcher');
    assert.deepEqual(npm.filter(line => /\bdist-tag\b/.test(line)), [moved('next'), UNHELD], 'next moves to it, never latest');
    assert.ok(events.includes('publish c'));
    assert.deepEqual(receipts, { a: 'passed', b: 'passed', c: 'passed' }, 'verified on npm as any package is');
    assert.equal(asked.length, tries);
    assert.ok(asked.every(path => path === '/v2/capabilities'));
    assert.deepEqual(outputs, {}, 'nothing for a later job: the launcher is on npm');
    const [line, ...more] = warnings(stdout);
    assert.deepEqual(more, [], stdout);
    assert.ok(line, stdout);
    assert.match(line, /^@scope\/launcher 0\.4\.38 is published at the next tag, not latest: /);
    assert.match(line, answer, 'hosted\'s answer, or why it could not be read');
    assert.match(line, /the oldest serve its hosted routes need \(agentrun\.hostedServeFloor in packages\/c\/package\.json\)/);
    assert.match(line, /latest stays on the previous @scope\/launcher\./);
    assert.ok(line.endsWith(`Once hosted serves ${FLOOR} or newer, an npm owner runs: ${DIST_TAG}`), line);
    assert.ok(!line.includes('\n'));
    assert.ok(summary.split('\n').includes(`- ${line}`), 'and in the step summary');
    assert.doesNotMatch(stderr, /stopped|failed/, 'not a failure');
  });
}

test('hosted unreachable: the launcher is published at next, and the warning says why', async () => {
  const url = await unreachable();
  const { status, stdout, npm, summary } = await publish({ HOSTED_CAPABILITIES_URL: url });
  assert.equal(status, 0);
  assert.ok(npm.includes(moved('next')), npm.join('\n'));
  const [line] = warnings(stdout);
  assert.ok(line.includes(`could not be read from ${url} (the request failed: ECONNREFUSED, after 4 tries)`), stdout);
  assert.ok(line.endsWith(DIST_TAG));
  assert.ok(summary.includes(line));
});

test('hosted at or above the floor: the launcher is published as latest, with no warning', async () => {
  for (const hosted of [FLOOR, '0.1.0-beta.69', '0.1.0']) {
    const { status, stderr, stdout, events, receipts, npm, outputs, summary } = await publish({ hosted });
    assert.equal(status, 0, stderr);
    assert.deepEqual(sorted(npm), sorted([published('a', 'latest'), published('b', 'latest'), ...launched('latest')]), hosted);
    assert.ok(events.includes('publish c'));
    assert.deepEqual(receipts, { a: 'passed', b: 'passed', c: 'passed' });
    assert.ok(stdout.includes(`hosted serves ${hosted}`), stdout);
    assert.deepEqual(outputs, {});
    assert.deepEqual(warnings(stdout), []);
    assert.equal(summary, '');
  }
});

test('a failed verification still fails the step when the launcher went out at next, and the warning is still said', async () => {
  for (const bad of ['b', 'c']) {
    const { status, stderr, stdout, npm, summary } = await publish({ hosted: 404, BAD: bad });
    assert.equal(status, 1, bad);
    assert.match(stderr, new RegExp(`a published package failed verification against the registry: ${bad}`));
    assert.ok(npm.includes(moved('next')), bad);
    assert.equal(warnings(stdout).length, 1, 'the launcher is on npm at next: that is still said');
    assert.ok(summary.includes(DIST_TAG));
  }
});

test('a publish npm refuses elsewhere does not hold the launcher back: it goes out at next, and its warning is said', async () => {
  const { status, stderr, stdout, npm, receipts, summary } = await publish({ PUBLISH_FAILS: 'b', hosted: 404 });
  assert.equal(status, 1);
  assert.match(stderr, /npm refused publishing b; every package published was verified/);
  assert.ok(npm.includes(moved('next')), npm.join('\n'));
  assert.deepEqual(receipts, { a: 'passed', b: undefined, c: 'passed' });
  assert.equal(warnings(stdout).length, 1, 'the launcher is on npm at next: that is said');
  assert.ok(summary.includes(DIST_TAG));
});

test('a launcher publish at next that npm refuses fails the step, and nothing says it went out', async () => {
  const { status, stderr, stdout, events, summary } = await publish({ PUBLISH_FAILS: 'c', hosted: 404 });
  assert.notEqual(status, 0);
  assert.match(stderr, /npm refused publishing c; every package published was verified/);
  assert.deepEqual(publishes(events), ['publish a', 'publish b', 'publish-failed c']);
  assert.deepEqual(warnings(stdout), []);
  assert.equal(summary, '');
});

test('a hosted check that can\'t run at all stops the release and publishes nothing: a floor that is not a version, or no URL it accepts', async () => {
  const { status, stderr, npm, asked, receipts, summary } = await publish({ floor: 'beta.68', hosted: 404 });
  assert.equal(status, 2);
  assert.match(stderr, /the hosted serve check of c stopped the release \(exit 2\): c: its hosted serve floor could not be checked \(agentrun\.hostedServeFloor is "beta\.68"/);
  assert.match(stderr, /; nothing was published\n/);
  assert.deepEqual(npm, []);
  assert.deepEqual(receipts, { a: undefined, b: undefined, c: undefined });
  assert.deepEqual(asked, []);
  assert.equal(summary, '');
  const noUrl = await publish({ HOSTED_CAPABILITIES_URL: 'api.agentrun.test' });
  assert.equal(noUrl.status, 2);
  assert.match(noUrl.stderr, /the hosted serve check of a stopped the release \(exit 2\): Usage: node scripts\/hosted-serve-floor\.mjs/);
  assert.deepEqual(noUrl.npm, []);
});

test('a re-run after the launcher went out at next skips it as published, without asking hosted', async () => {
  const [first, again] = await publishRuns([{ hosted: 404 }, { hosted: FLOOR }]);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(again.npm, [], 'a version is never published twice; an npm owner moves latest');
  assert.deepEqual(again.asked, []);
  assert.ok(again.stdout.includes('Verified existing c'));
  assert.deepEqual(warnings(again.stdout), []);
});

// npm's dist-tags only move forward. A re-run of an older release's failed publish, once a newer release has published its
// packages, would publish the older versions with --tag latest (or next) and move the tag back, so a fresh `npx @parcha/agentrun`
// installed the older CLI. Each package's tag is checked against npm's right before its publish (scripts/publish-dist-tag.mjs).
const distTagsPath = name => `/-/package/${name.replace('/', '%2f')}/dist-tags`;
const supersededLine = (name, tag, current, version) => `npm's ${tag} ${name} is ${current}, newer than ${version}; ${version} is published under the superseded tag so ${tag} stays on ${current}.`;

test('the step asks the dist-tag pick for each package, with the tag the hosted check chose, before its publish', () => {
  assert.match(step, /node scripts\/publish-dist-tag\.mjs --package "\$package" --tag "\$tag"/);
  const at = text => step.indexOf(text);
  assert.ok(at('scripts/hosted-serve-floor.mjs --package') < at('scripts/publish-dist-tag.mjs --package'), 'after the hosted check picks the tag');
  assert.ok(at('scripts/publish-dist-tag.mjs --package') < at('scripts/npm-publish-signed.sh '), 'before npm publish');
});

test('npm\'s dist-tags older than the release, absent, or at its version: every package as latest, each read once before its publish, the launcher\'s latest read back, nothing warned', async () => {
  for (const distTags of [{}, { '@scope/launcher': 404 }, { '@scope/launcher': {} }, { '@scope/launcher': { latest: '0.4.38' } }]) {
    const { status, stderr, stdout, events, npm, registryAsked, summary } = await publish({ distTags });
    assert.equal(status, 0, stderr);
    assert.deepEqual(sorted(npm), sorted([published('a', 'latest'), published('b', 'latest'), ...launched('latest')]), JSON.stringify(distTags));
    assert.deepEqual(sorted(registryAsked), sorted([...Object.values(manifests).map(manifest => distTagsPath(manifest.name)), distTagsPath('@scope/launcher')]), 'npm\'s dist-tags for each package, read once, and the launcher\'s again once it is out, never from registry.npmjs.org');
    assert.ok(events.lastIndexOf('dist-tags c') > events.indexOf('publish c'), 'the read-back is after the launcher\'s publish');
    for (const pkg of ['a', 'b', 'c']) assert.ok(events.includes(`dist-tags ${pkg}`) && events.indexOf(`dist-tags ${pkg}`) < events.indexOf(`publish-start ${pkg}`), pkg);
    assert.deepEqual(warnings(stdout), []);
    assert.equal(summary, '');
  }
});

test('a held launcher goes out at next while npm\'s next is older or absent, with the hosted warning alone', async () => {
  for (const distTags of [{}, { '@scope/launcher': { latest: '0.4.37' } }, { '@scope/launcher': 404 }, { '@scope/launcher': { latest: '0.5.0', next: '0.4.38' } }]) {
    const { status, stderr, stdout, npm, registryAsked, summary } = await publish({ hosted: 404, distTags });
    assert.equal(status, 0, stderr);
    assert.deepEqual(sorted(npm), sorted([published('a', 'latest'), published('b', 'latest'), ...launched('next')]), JSON.stringify(distTags));
    assert.equal(registryAsked.length, 3);
    const [line, ...more] = warnings(stdout);
    assert.deepEqual(more, [], stdout);
    assert.ok(line.endsWith(DIST_TAG), line);
    assert.ok(summary.includes(`- ${line}`));
  }
});

test('npm\'s latest newer than the launcher (a re-run after a newer release): it goes out under superseded, latest is never named, the warning is said, and the step passes', async () => {
  for (const latest of ['0.4.40', '0.5.0', '0.4.39-beta.1']) {
    const { status, stderr, stdout, events, npm, receipts, summary } = await publish({ distTags: { '@scope/launcher': { latest, next: '0.4.37' } } });
    assert.equal(status, 0, stderr);
    assert.deepEqual(sorted(npm), sorted([published('a', 'latest'), published('b', 'latest'), ...launched('superseded')]), latest);
    assert.ok(!npm.some(line => line.includes('c.tgz') && line.includes('--tag latest')), 'latest is never given the older launcher');
    assert.deepEqual(npm.filter(line => /\bdist-tag\b/.test(line)), [moved('superseded'), UNHELD], 'superseded moves to it, never latest');
    assert.deepEqual(events.filter(event => /^(wait|verified) /.test(event)).sort(), ['verified a', 'verified b', 'verified c', 'wait a', 'wait b', 'wait c'], 'verified as any publish is');
    assert.deepEqual(receipts, { a: 'passed', b: 'passed', c: 'passed' });
    const line = supersededLine('@scope/launcher', 'latest', latest, '0.4.38');
    assert.deepEqual(warnings(stdout), [line]);
    assert.ok(summary.split('\n').includes(`- ${line}`), 'and in the step summary');
    assert.doesNotMatch(stderr, /stopped|failed/, 'not a failure');
  }
});

test('a package that pins none superseded goes out under superseded alone; the rest as latest', async () => {
  const { status, stderr, stdout, npm, summary } = await publish({ distTags: { '@scope/a': { latest: '0.1.0' } } });
  assert.equal(status, 0, stderr);
  assert.deepEqual(sorted(npm), sorted([published('a', 'superseded'), published('b', 'latest'), ...launched('latest')]));
  const line = supersededLine('@scope/a', 'latest', '0.1.0', '0.1.0-beta.99');
  assert.deepEqual(warnings(stdout), [line]);
  assert.ok(summary.includes(`- ${line}`));
});

test('npm\'s next newer than a held launcher: it goes out under superseded, next is never named, and the hosted line\'s dist-tag command is not said', async () => {
  const { status, stderr, stdout, npm, receipts, summary } = await publish({ hosted: 404, distTags: { '@scope/launcher': { latest: '0.4.37', next: '0.4.39' } } });
  assert.equal(status, 0, stderr);
  assert.deepEqual(sorted(npm), sorted([published('a', 'latest'), published('b', 'latest'), ...launched('superseded')]));
  assert.ok(!npm.some(line => line.includes('c.tgz') && /--tag (latest|next) /.test(line)));
  assert.deepEqual(receipts, { a: 'passed', b: 'passed', c: 'passed' });
  const line = supersededLine('@scope/launcher', 'next', '0.4.39', '0.4.38');
  assert.deepEqual(warnings(stdout), [line], 'one warning: moving latest to this launcher would move it back');
  assert.ok(summary.includes(`- ${line}`));
  assert.ok(!summary.includes(DIST_TAG));
});

test('npm\'s dist-tags unreadable: nothing is published, and the step fails saying why', async () => {
  const { status, stderr, stdout, events, npm, receipts, registryAsked, summary } = await publish({ distTags: { '@scope/b': 503 } });
  assert.equal(status, 1);
  assert.deepEqual(npm, [], 'no package is published, b or any other');
  assert.deepEqual(publishes(events), []);
  assert.deepEqual(receipts, { a: undefined, b: undefined, c: undefined });
  assert.deepEqual(sorted(registryAsked), sorted([distTagsPath('@scope/a'), ...Array(4).fill(distTagsPath('@scope/b')), distTagsPath('@scope/launcher')]), 'a few bounded tries');
  assert.match(stderr, /the dist-tag check of b stopped the release \(exit 1\): npm's dist-tags for @scope\/b could not be read \(HTTP 503, after 4 tries\), so 0\.1\.0-beta\.99 was not published: without them it can't tell whether latest is newer; nothing was published/);
  assert.deepEqual(warnings(stdout), []);
  assert.equal(summary, '');
});

test('a held launcher whose next npm answers as no version stops the release: nothing is published, and nothing warns that it went out', async () => {
  const { status, stderr, stdout, npm, receipts, summary } = await publish({ hosted: 404, distTags: { '@scope/launcher': { latest: '0.4.37', next: 'soon' } } });
  assert.equal(status, 1);
  assert.deepEqual(npm, []);
  assert.deepEqual(receipts, { a: undefined, b: undefined, c: undefined });
  assert.match(stderr, /the dist-tag check of c stopped the release \(exit 1\): npm's dist-tags for @scope\/launcher could not be read \(its next is "soon", not a version, after 4 tries\)/);
  assert.deepEqual(warnings(stdout), []);
  assert.equal(summary, '');
});

test('a dist-tag pick that names any other tag stops the release before anything is published', async () => {
  for (const says of ['beta', '', 'next', 'latest\nnext']) {
    const { status, stderr, npm, receipts } = await publish({ DIST_TAG_SAYS: says });
    assert.equal(status, 1, JSON.stringify(says));
    assert.deepEqual(npm, [], 'nothing is published');
    assert.deepEqual(receipts, { a: undefined, b: undefined, c: undefined });
    assert.ok(stderr.includes(`the dist-tag check of a named ${JSON.stringify(says).replace('\\n', '\n')}, not latest or superseded`), stderr);
  }
});

test('a re-run after a publish npm refused resumes: what went out is skipped, the rest is checked and published, and its latest kept up', async () => {
  const [first, again] = await publishRuns([{ PUBLISH_FAILS: 'b' }, { LATEST_LAGS: 'b' }]);
  assert.equal(first.status, 1);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(again.npm, [published('b', 'latest'), `dist-tag add @scope/b@0.1.0-beta.99 latest ${REGISTRY}`], 'the launcher went out as latest earlier, so b\'s lagging latest moves');
  assert.ok(again.stdout.includes('Verified existing a') && again.stdout.includes('Verified existing c'));
  assert.deepEqual(again.registryAsked, [distTagsPath('@scope/b'), distTagsPath('@scope/launcher')], 'a is not asked about; c, already published, only has latest read back');
  assert.ok(again.stdout.includes("npm's latest @scope/launcher is 0.4.38, the version this release published."), again.stdout);
});

// Releases overlap in publish: each launcher waits for the older releases' launcher steps before its upload, then reads npm's latest
// back. This workflow can't move a dist-tag, so an older version holding latest after that fails the step with the command to run.
test('an older launcher that lands after this one fails the step after every verification, naming the exact dist-tag command', async () => {
  const { status, stdout, stderr, events, receipts, summary } = await publish({ landed: { '@scope/launcher': { latest: '0.4.37' } } });
  assert.equal(status, 1);
  assert.deepEqual(publishes(events), ['publish a', 'publish b', 'publish c']);
  assert.deepEqual(receipts, { a: 'passed', b: 'passed', c: 'passed' }, 'every package published is verified first');
  const line = `npm's latest @scope/launcher is 0.4.37 5 minutes after 0.4.38 went out as latest, so an older version may hold latest. This workflow can't move it (a trusted publisher can only publish); an npm owner runs: ${DIST_TAG}`;
  assert.ok(stdout.split('\n').includes(`::error::${line}`), stdout);
  assert.ok(summary.split('\n').includes(`- ${line}`), 'and in the step summary');
  assert.match(stderr, /npm's latest names an older version than c published as latest\n$/);
});

// A re-run of an older release's publish job, after a newer release's launcher went out: the wait orders unfinished runs only, so it
// also names newer launchers that went out, and this launcher goes out under superseded, never as latest.
test('a launcher whose wait finds a newer release\'s launcher out goes under superseded: warned, no read-back, the step passes', async () => {
  const { status, stdout, stderr, events, npm, registryAsked, summary } = await publish({ NEWER_LAUNCHER: 'v0.1.0-beta.100 (run 100)' });
  assert.equal(status, 0, stderr);
  assert.ok(events.includes('older-launchers latest'), 'asked with the tag the check chose');
  assert.ok(npm.includes(moved('superseded')), npm.join('\n'));
  assert.ok(npm.includes(published('a', 'latest')) && npm.includes(published('b', 'latest')));
  const line = 'A newer release uploaded its launcher before this one: v0.1.0-beta.100 (run 100). This launcher goes out under the superseded tag, so latest never moves back to it.';
  assert.deepEqual(warnings(stdout), [line]);
  assert.ok(summary.split('\n').includes(`- ${line}`));
  assert.equal(registryAsked.filter(path => path === distTagsPath('@scope/launcher')).length, 1, 'the check read it once; nothing reads latest back');
});

test('a launcher held at next is waited for with next, and goes out at next whatever newer launchers there are', async () => {
  const { status, stderr, events, npm } = await publish({ hosted: 404, NEWER_LAUNCHER: 'v0.1.0-beta.100 (run 100)' });
  assert.equal(status, 0, stderr);
  assert.ok(events.includes('older-launchers next'));
  assert.ok(npm.includes(moved('next')));
});

// A re-run after the read-back failed finds the launcher on npm and skips it; it reads latest back again from npm's dist-tags
// alone, so the re-run fails too until an npm owner moves latest, and passes once latest names the launcher or newer.
test('a re-run after a failed read-back fails again with the same command, and passes once latest is moved', async () => {
  const landed = { '@scope/launcher': { latest: '0.4.37' } };
  const [first, again, moved] = await publishRuns([{ landed }, { landed }, { landed: { '@scope/launcher': { latest: '0.4.38' } } }]);
  assert.equal(first.status, 1);
  assert.equal(again.status, 1);
  assert.deepEqual(again.npm, [], 'nothing is published twice');
  assert.ok(again.stdout.includes('Verified existing c'));
  const line = `npm's latest @scope/launcher is 0.4.37 5 minutes after 0.4.38 went out as latest, so an older version may hold latest. This workflow can't move it (a trusted publisher can only publish); an npm owner runs: ${DIST_TAG}`;
  assert.ok(again.stdout.split('\n').includes(`::error::${line}`), again.stdout);
  assert.match(again.stderr, /npm's latest names an older version than c published as latest\n$/);
  assert.equal(moved.status, 0, moved.stderr);
  assert.ok(moved.stdout.includes("npm's latest @scope/launcher is 0.4.38, the version this release published."));
});

// A re-run reads the tag its launcher went out under from the earlier attempt's log: a launcher kept off latest (next or
// superseded) is not read back, whatever npm's tags say since; one that went out as latest is read back as after its upload.
const keptOff = tag => `c went out under ${tag} on an earlier attempt of this run, kept off latest: latest is not read back.`;

test('a re-run after the launcher went out as latest reads latest back, though npm\'s next names its version since', async () => {
  const landed = { '@scope/launcher': { latest: '0.4.37' } };
  const [first, again] = await publishRuns([{ landed }, { landed: { '@scope/launcher': { latest: '0.4.37', next: '0.4.38' } } }]);
  assert.equal(first.status, 1);
  assert.ok(first.stdout.split('\n').includes('The launcher c went out under latest.'), first.stdout);
  assert.equal(again.status, 1, 'the record says latest, so next naming 0.4.38 does not pass it');
  assert.ok(again.events.includes('earlier-tag c'));
  assert.ok(again.stdout.includes("::error::npm's latest @scope/launcher is 0.4.37"), again.stdout);
  assert.ok(!again.stdout.includes('an earlier try of this release published it under next'), again.stdout);
});

test('a re-run after the launcher went out under superseded passes without reading latest back', async () => {
  const [first, again] = await publishRuns([{ NEWER_LAUNCHER: 'v0.1.0-beta.100 (run 100)', BAD: 'a' }, {}]);
  assert.equal(first.status, 1);
  assert.ok(first.stdout.split('\n').includes('The launcher c went out under superseded.'), first.stdout);
  assert.equal(again.status, 0, again.stderr);
  assert.ok(again.events.includes('earlier-tag c'));
  assert.ok(again.stdout.includes(keptOff('superseded')), again.stdout);
  assert.deepEqual(again.registryAsked, [], 'npm\'s dist-tags are not read for a launcher kept off latest');
});

test('a re-run after the launcher went out at next passes once a later release has moved next on', async () => {
  const [first, again] = await publishRuns([{ hosted: 404, BAD: 'a' }, { distTags: { '@scope/launcher': { latest: '0.4.37', next: '0.4.39' } } }]);
  assert.equal(first.status, 1);
  assert.ok(first.stdout.split('\n').includes('The launcher c went out under next.'), first.stdout);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(again.npm, []);
  assert.ok(again.stdout.includes(keptOff('next')), again.stdout);
  assert.deepEqual(again.registryAsked, []);
});

// npm holding the launcher says only that an attempt uploaded it under the holding tag; the record says its tag moved. Without one,
// the re-run moves the tag again, by the same pick and the same wait as a first move, and uploads nothing.
test('a re-run whose earlier attempts logged no tag, or whose logs cannot be read, moves the launcher\'s tag again without uploading it', async () => {
  const newer = { NEWER_LAUNCHER: 'v0.1.0-beta.100 (run 100)' };
  for (const [env, said] of [[{ NO_RECORD: '1' }, 'No earlier attempt of this run records c going out: this one moves its tag.'], [{ EARLIER_FAIL: '1' }, 'The earlier attempts\' logs could not be read for c\'s tag: this attempt moves its tag again.']]) {
    const [, again] = await publishRuns([{ ...newer, BAD: 'a' }, { ...newer, ...env }]);
    assert.equal(again.status, 0, again.stderr);
    assert.ok(again.stdout.includes(said), again.stdout);
    assert.deepEqual(again.npm, [moved('superseded'), UNHELD], 'the wait still finds the newer launcher: superseded, never latest');
    assert.deepEqual(again.receipts.c, 'passed');
  }
});

// An attempt that ended between the launcher's upload and its move: the re-run finds it on npm under the holding tag alone.
test('a re-run after the launcher\'s tag move failed moves it, uploads nothing, and reads latest back', async () => {
  for (const first of [{ MOVE_REFUSED: 'c' }, { PINS_NEVER: 'c' }, { PINS_UNLISTED: 'c' }, { OLDER_LAUNCHERS_FAIL: '1' }]) {
    const [failed, again] = await publishRuns([first, {}]);
    assert.equal(failed.status, 1, JSON.stringify(first));
    assert.ok(!failed.stdout.includes('The launcher c went out under'), failed.stdout);
    assert.equal(again.status, 0, again.stderr);
    assert.deepEqual(again.npm, [moved('latest'), UNHELD], JSON.stringify(first));
    assert.ok(again.stdout.includes('The launcher c went out under latest.'), again.stdout);
    assert.ok(again.stdout.includes("npm's latest @scope/launcher is 0.4.38, the version this release published."), again.stdout);
    assert.equal(again.receipts.c, 'passed');
  }
});

test('a holding tag npm does not remove is a warning: the launcher went out, and nothing installs from that tag', async () => {
  const { status, stderr, stdout, npm } = await publish({ UNHOLD_REFUSED: 'c' });
  assert.equal(status, 0, stderr);
  assert.deepEqual(npm.filter(line => /\bdist-tag\b/.test(line)), [moved('latest'), UNHELD]);
  assert.deepEqual(warnings(stdout), [`The holding tag ${HOLD} stays on @scope/launcher: npm did not remove it. Nothing installs from it.`]);
});

// serve goes up after the other release packages (lastUploads), once npm accepted them all: it pins them exactly and goes out as latest.
test('the packages in lastUploads go up after the others, as latest', async () => {
  const { status, stderr, events, npm } = await publish({ LAST_UPLOADS: 'b' });
  assert.equal(status, 0, stderr);
  assert.ok(events.indexOf('publish a') < events.indexOf('publish-start b'), `a's upload ends before b's starts: ${events.join(', ')}`);
  assert.deepEqual(publishes(events), ['publish a', 'publish b', 'publish c']);
  assert.ok(npm.includes(published('b', 'latest')));
});

// beta.589: serve went up first as latest, then npm refused the other nine on a Sigstore error, and serve@latest named pins npm never got.
test('a last upload is held back when npm refused another package: it is never uploaded, and the step fails naming both', async () => {
  const { status, stderr, events, npm, receipts } = await publish({ LAST_UPLOADS: 'b', PUBLISH_FAILS: 'a' });
  assert.equal(status, 1);
  assert.equal(events.indexOf('publish-start b'), -1, events.join(', '));
  assert.ok(!npm.some(line => line.includes('.release/packages/b.tgz')), 'b never reached npm');
  assert.match(stderr, /^b is held back: npm refused a, which it pins, so it would go out naming a version npm does not have\.$/m);
  assert.equal(receipts.a, undefined);
  assert.equal(receipts.b, undefined);
  assert.match(stderr, /npm refused publishing a b; every package published was verified/);
});

// beta.603 and beta.604: npm refused workflow-ui (no trusted publisher), which neither serve nor the launcher pins, and serve was held
// back for it, so the launcher's wait for serve never ended. A refused package holds back only what pins it.
test('a refused package the last upload does not pin holds nothing back: it goes up as latest, and the launcher goes up at once', async () => {
  const { status, stdout, stderr, events, npm, receipts } = await publish({ LAST_UPLOADS: 'b', PUBLISH_FAILS: 'a', DEPS_NEVER: 'c', pins: { b: [] } });
  assert.equal(status, 1);
  assert.ok(npm.includes(published('b', 'latest')), `b went up as latest: ${events.join(', ')}`);
  assert.doesNotMatch(stderr, /held back/);
  assert.match(stdout, /^npm refused a, which b does not pin, so b goes up\.$/m);
  assert.ok(!events.some(event => event.startsWith('deps')), `the launcher pins b alone, so it does not wait before its upload: ${events.join(', ')}`);
  assert.ok(events.includes('tagged c latest'), events.join(', '));
  assert.deepEqual(receipts, { a: undefined, b: 'passed', c: 'passed' });
  assert.match(stderr, /npm refused publishing a; every package published was verified/);
});

// The launcher pins a only through b (c -> b -> a), as it pins the kernel only through serve: a pin at any depth counts.
test('a refused package the launcher pins only through the last upload holds that back, and the launcher waits for its pins', async () => {
  const { status, stderr, events, npm } = await publish({ LAST_UPLOADS: 'b', PUBLISH_FAILS: 'a', DEPS_NEVER: 'c' });
  assert.equal(status, 1);
  assert.ok(!npm.some(line => line.includes('.release/packages/b.tgz')), 'b never reached npm');
  assert.ok(events.includes('deps-never c') && !events.includes('publish-start c'), `the launcher pins a through b: ${events.join(', ')}`);
  assert.match(stderr, /npm refused publishing a b c; every package published was verified/);
});

test('a refused package the launcher does not pin, at any depth, does not make it wait before its upload', async () => {
  const { stderr, events } = await publish({ PUBLISH_FAILS: 'a', DEPS_NEVER: 'c', pins: { b: [] } });
  assert.ok(!events.some(event => event.startsWith('deps')), `no wait before the upload: ${events.join(', ')}`);
  assert.ok(events.includes(`tagged c ${HOLD}`) && events.includes('tagged c latest'), events.join(', '));
  assert.match(stderr, /npm refused publishing a; every package published was verified/);
});

test('pins that cannot be read count as pinned: the last upload is held back, and the launcher waits for its pins', async () => {
  const { status, stderr, events, npm } = await publish({ LAST_UPLOADS: 'b', PUBLISH_FAILS: 'a', DEPS_NEVER: 'c', pins: { b: [], c: [] }, pinsUnread: true });
  assert.equal(status, 1);
  assert.ok(!npm.some(line => line.includes('.release/packages/b.tgz')), 'b never reached npm');
  assert.match(stderr, /^b is held back: npm refused a \(the pins of b could not be read\), which it pins, so it would go out naming a version npm does not have\.$/m);
  assert.ok(events.includes('deps-never c') && !events.includes('publish-start c'), `the launcher waited: ${events.join(', ')}`);
});

test('a last upload npm refuses itself is recorded as refused, after the others went up and were verified', async () => {
  const { status, stderr, events, receipts } = await publish({ LAST_UPLOADS: 'b', PUBLISH_FAILS: 'b' });
  assert.equal(status, 1);
  assert.ok(events.indexOf('publish a') < events.indexOf('publish-start b'));
  assert.deepEqual(publishes(events), ['publish a', 'publish c', 'publish-failed b']);
  assert.deepEqual(receipts, { a: 'passed', b: undefined, c: 'passed' });
  assert.match(stderr, /npm refused publishing b; every package published was verified/);
});

test('a re-run after a held-back last upload uploads what npm refused, then the last upload', async () => {
  const [first, second] = await publishRuns([{ LAST_UPLOADS: 'b', PUBLISH_FAILS: 'a' }, { LAST_UPLOADS: 'b' }]);
  assert.equal(first.status, 1);
  assert.equal(second.status, 0, second.stderr);
  assert.ok(second.events.indexOf('publish a') < second.events.indexOf('publish-start b'), second.events.join(', '));
  assert.deepEqual(second.receipts, { a: 'passed', b: 'passed', c: 'passed' });
});

test('a launcher whose wait for the older launchers fails is held back as a refused publish; the others are published and verified', async () => {
  const { status, stderr, events, npm, receipts } = await publish({ OLDER_LAUNCHERS_FAIL: '1' });
  assert.equal(status, 1);
  assert.deepEqual(publishes(events), ['publish a', 'publish b', 'publish c']);
  assert.ok(npm.includes(published('c', HOLD)), 'the launcher went up under the holding tag');
  assert.deepEqual(npm.filter(line => /\bdist-tag\b/.test(line)), [], 'and its tag never moved');
  assert.deepEqual(receipts, { a: 'passed', b: 'passed', c: undefined });
  assert.match(stderr, /npm refused publishing c; every package published was verified/);
});
