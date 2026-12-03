// How long npm took to list each upload (scripts/release-listing-lag.mjs): the publish step's upload times against npm's time for
// each version, slowest first, written for the step summary and the release's evidence, and never a failure.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { lagTable, listedAt, listingLags, main, minutes } from './release-listing-lag.mjs';

const REGISTRY = 'https://registry.test/';
const plan = [
  { name: '@scope/serve', version: '0.1.0-beta.9', directory: 'serve' },
  { name: '@scope/computer', version: '0.1.0-beta.9', directory: 'computer' },
  { name: '@scope/launcher', version: '0.4.9', directory: 'launcher' },
];
/** A registry of full packuments: `times` maps a package name to its `time`, or to a status it answers with. Records each URL asked. */
const registry = times => {
  const asked = [];
  const fetchImpl = async (url, options) => {
    asked.push({ url, accept: options.headers.accept });
    const name = decodeURIComponent(url.slice(REGISTRY.length));
    const time = times[name];
    if (time instanceof Error) throw time;
    if (typeof time === 'number') return new Response(null, { status: time });
    if (time === undefined) return new Response(null, { status: 404 });
    return Response.json({ name, time });
  };
  return { fetchImpl, asked };
};

test('a span reads as minutes and seconds', () => {
  assert.equal(minutes(612_000), '10:12');
  assert.equal(minutes(75_400), '1:15');
  assert.equal(minutes(5_000), '0:05');
  assert.equal(minutes(75_600), '1:16', 'to the nearest second');
  assert.equal(minutes(-3_000), '-0:03', 'npm\'s clock ahead of the runner\'s shows as such');
  for (const none of [undefined, null, Number.NaN]) assert.equal(minutes(none), '-');
});

test('npm\'s time for a version is read from its full packument, up to four tries 15 s apart, and left unread after that', async () => {
  const waits = [];
  const wait = async ms => { waits.push(ms); };
  const { fetchImpl, asked } = registry({ '@scope/serve': { '0.1.0-beta.9': '2026-12-02T22:46:00.000Z', '0.1.0-beta.8': '2026-12-01T00:00:00.000Z' } });
  assert.equal(await listedAt('@scope/serve', '0.1.0-beta.9', { registry: REGISTRY, fetchImpl, wait }), '2026-12-02T22:46:00.000Z');
  assert.deepEqual(asked, [{ url: `${REGISTRY}%40scope%2Fserve`, accept: 'application/json' }], 'the full packument: the abbreviated one has no time');
  assert.deepEqual(waits, [], 'a first read that works waits for nothing');
  let calls = 0;
  const flaky = async (...args) => (calls++ === 0 ? new Response(null, { status: 503 }) : fetchImpl(...args));
  assert.equal(await listedAt('@scope/serve', '0.1.0-beta.9', { registry: REGISTRY, fetchImpl: flaky, wait }), '2026-12-02T22:46:00.000Z');
  assert.deepEqual(waits, [15_000], 'the next try is 15 s later');
  // beta.122's launcher: npm listed it seconds before the read, and back-to-back reads both got the copy from before.
  waits.length = 0;
  let reads = 0;
  const stale = async (...args) => (reads++ < 3 ? Response.json({ time: { '0.1.0-beta.8': '2026-12-01T00:00:00.000Z' } }) : fetchImpl(...args));
  assert.equal(await listedAt('@scope/serve', '0.1.0-beta.9', { registry: REGISTRY, fetchImpl: stale, wait }), '2026-12-02T22:46:00.000Z', 'a cached packument from before npm listed the version is read again, until the fourth try');
  assert.equal(reads, 4);
  assert.deepEqual(waits, [15_000, 15_000, 15_000]);
  for (const answer of [503, new Error('socket hang up'), {}, { '0.1.0-beta.9': 'soon' }, { '0.1.0-beta.9': 7 }]) {
    waits.length = 0;
    const failing = registry({ '@scope/serve': answer });
    assert.equal(await listedAt('@scope/serve', '0.1.0-beta.9', { registry: REGISTRY, fetchImpl: failing.fetchImpl, wait }), undefined);
    assert.equal(failing.asked.length, 4, 'four tries, no more');
    assert.deepEqual(waits, [15_000, 15_000, 15_000], 'none after the last');
  }
});

test('each upload\'s lag is npm\'s time less the upload\'s, slowest first, unread ones last, lines for no planned package skipped', async () => {
  const { fetchImpl } = registry({
    '@scope/serve': { '0.1.0-beta.9': '2026-12-02T22:37:21.000Z' },
    '@scope/computer': { '0.1.0-beta.9': '2026-12-02T22:42:01.000Z' },
    '@scope/launcher': 503,
  });
  const uploads = ['serve 2026-12-02T22:35:46.000Z', 'computer 2026-12-02T22:35:51.000Z', 'launcher 2026-12-02T22:42:20.000Z', 'other 2026-12-02T22:35:51.000Z', 'serve not-a-time', '', '  '].join('\n');
  const waits = [];
  const rows = await listingLags({ plan, uploads, registry: REGISTRY, fetchImpl, wait: async ms => { waits.push(ms); } });
  assert.deepEqual(waits, [15_000, 15_000, 15_000], 'only the launcher, which npm would not answer for, was tried again, with the wait given');
  assert.deepEqual(rows, [
    { package: '@scope/computer', version: '0.1.0-beta.9', uploaded: '2026-12-02T22:35:51.000Z', listed: '2026-12-02T22:42:01.000Z', lagMs: 370_000 },
    { package: '@scope/serve', version: '0.1.0-beta.9', uploaded: '2026-12-02T22:35:46.000Z', listed: '2026-12-02T22:37:21.000Z', lagMs: 95_000 },
    { package: '@scope/launcher', version: '0.4.9', uploaded: '2026-12-02T22:42:20.000Z', listed: null, lagMs: null },
  ]);
  assert.equal(lagTable(rows), [
    '### How long npm took to list each upload',
    '',
    '| Package | Version | Uploaded | Listed by npm | Lag |',
    '|---|---|---|---|---|',
    '| @scope/computer | 0.1.0-beta.9 | 2026-12-02T22:35:51.000Z | 2026-12-02T22:42:01.000Z | 6:10 |',
    '| @scope/serve | 0.1.0-beta.9 | 2026-12-02T22:35:46.000Z | 2026-12-02T22:37:21.000Z | 1:35 |',
    '| @scope/launcher | 0.4.9 | 2026-12-02T22:42:20.000Z | could not be read | - |',
    '',
  ].join('\n'));
  assert.equal(lagTable([]), 'No upload to measure npm\'s listing lag for.\n');
});

test('the command writes the evidence file and prints the table, and a release it can\'t measure says why, as not measured', async t => {
  const root = mkdtempSync(join(tmpdir(), 'listing-lag-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.release/publish'), { recursive: true });
  const none = await main({ root, registry: REGISTRY, fetchImpl: registry({}).fetchImpl });
  assert.equal(none.measured, false);
  assert.match(none.summary, /^npm's listing lag was not measured \(.*release-plan\.json.*\)\.\n$/);
  writeFileSync(join(root, '.release/release-plan.json'), JSON.stringify({ packages: plan }));
  const noUploads = await main({ root, registry: REGISTRY, fetchImpl: registry({}).fetchImpl });
  assert.equal(noUploads.measured, false);
  assert.match(noUploads.summary, /^npm's listing lag was not measured \(.*uploaded.*\)\.\n$/);
  writeFileSync(join(root, '.release/publish/uploaded'), 'serve 2026-12-02T22:35:46.000Z\n');
  const { fetchImpl } = registry({ '@scope/serve': { '0.1.0-beta.9': '2026-12-02T22:45:58.000Z' } });
  const { measured, summary: table } = await main({ root, registry: REGISTRY, fetchImpl });
  assert.equal(measured, true);
  assert.match(table, /\| @scope\/serve \| 0\.1\.0-beta\.9 \| 2026-12-02T22:35:46\.000Z \| 2026-12-02T22:45:58\.000Z \| 10:12 \|/);
  assert.deepEqual(JSON.parse(readFileSync(join(root, '.release/listing-lag.json'), 'utf8')), [
    { package: '@scope/serve', version: '0.1.0-beta.9', uploaded: '2026-12-02T22:35:46.000Z', listed: '2026-12-02T22:45:58.000Z', lagMs: 612_000 },
  ]);
});

test('run as a command, a release it can\'t measure prints why and exits 1, for the workflow to warn', t => {
  const root = mkdtempSync(join(tmpdir(), 'listing-lag-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = spawnSync(process.execPath, [fileURLToPath(new URL('./release-listing-lag.mjs', import.meta.url))], { cwd: root, encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.match(run.stdout, /^npm's listing lag was not measured \(.*release-plan\.json.*\)\.\n$/);
});
