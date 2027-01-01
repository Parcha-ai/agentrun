import assert from 'node:assert/strict';
import { test } from 'node:test';
import { falTable, priceIn } from '../packages/serve/dist/fal-price.js';
import { diffTable, entryOf, FAL_MODELS, FAL_PRICING, issuePlan, lengthRules, NEW_DAYS, priceShape, pricedOffers, pricingChecks, readCatalogPages, readFalCatalog, readPrices, report, tokenRatesShape, noPriceOffers, UNCOUNTED_SHOWN, UNCOUNTED_UNITS, uncountedOffers, UNRECOGNISED_UNIT, withLengths } from './fal-freshness.mjs';

const NOW = Date.parse('2026-12-07T12:00:00Z');
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
/** A clock the waits move, and the waits it was asked for. */
const clock = () => {
  let at = NOW;
  const waits = [];
  return { now: () => at, wait: async (ms) => { waits.push(ms); at += ms; }, waits };
};

test('a catalog entry keeps its id, category, date, retirement and replacement alone; a bad id is no entry', () => {
  assert.deepEqual(entryOf({
    endpoint_id: 'fal-ai/flux/schnell',
    metadata: { display_name: 'FLUX.1 [schnell]', category: 'text-to-image', description: '<b>fast</b>', date: '2024-08-01T00:00:00.000Z', kind: 'inference', thumbnail_url: 'https://x' },
    retires_at: '2026-12-31T08:00:00.000Z', replacement: 'fal-ai/flux-2/schnell', openapi: {},
  }), { id: 'fal-ai/flux/schnell', category: 'text-to-image', date: '2024-08-01T00:00:00.000Z', retires_at: '2026-12-31T08:00:00.000Z', replacement: 'fal-ai/flux-2/schnell' });
  assert.deepEqual(entryOf({ endpoint_id: 'fal-ai/wan-22-trainer/t2v', metadata: { category: 'training', kind: 'training' }, retires_at: null, replacement: null }), { id: 'fal-ai/wan-22-trainer/t2v', category: 'training', training: true });
  assert.deepEqual(entryOf({ endpoint_id: 'fal-ai/x', metadata: { category: 'Text To Image!', date: 'yesterday' }, replacement: '../etc' }), { id: 'fal-ai/x' });
  for (const endpoint_id of ['flux', 'fal-ai/../x', 'fal-ai/x?y', '', 7, 'fal-ai//x']) assert.equal(entryOf({ endpoint_id }), undefined, String(endpoint_id));
});

test('the catalog JSON is read only as { read_at, models } of entry fields; anything else is refused', () => {
  const good = { read_at: '2026-12-07T06:41:00.000Z', models: [{ id: 'fal-ai/flux/schnell', category: 'text-to-image' }, { id: 'fal-ai/t/train', training: true }] };
  assert.deepEqual(readFalCatalog(good), good);
  for (const [bad, why] of [
    [{ ...good, extra: 1 }, /not \{ read_at, models \}/],
    [{ models: good.models }, /no read_at/],
    [{ ...good, models: [] }, /no models/],
    [{ ...good, models: [{ id: 'fal-ai/x', display_name: 'X' }] }, /display_name/],
    [{ ...good, models: [{ id: 'fal-ai/x', category: '<script>' }] }, /category/],
    [{ ...good, models: [{ id: 'nope' }] }, /: id/],
    [{ ...good, models: [{ id: 'fal-ai/x', training: 'yes' }] }, /training/],
    [{ ...good, models: [{ category: 'text-to-image' }] }, /no id/],
  ]) assert.throws(() => readFalCatalog(bad), why);
});

test('the catalog is read page by page by its cursor, with no key, waiting as a 429 says', async () => {
  const time = clock();
  const asked = [];
  const answers = [
    json({ models: [{ endpoint_id: 'fal-ai/a', metadata: { category: 'text-to-image' } }, { metadata: {} }], has_more: true, next_cursor: 'Mg' }),
    json({ error: 'Too Many Requests' }, 429, { 'retry-after': '55' }),
    json({ models: [{ endpoint_id: 'fal-ai/b' }], has_more: false, next_cursor: null }),
  ];
  const models = await readCatalogPages({ fetch: async (url, init) => { asked.push([url, init.headers]); return answers.shift(); }, ...time });
  assert.deepEqual(models, [{ id: 'fal-ai/a', category: 'text-to-image' }, { id: 'fal-ai/b' }]);
  assert.deepEqual(asked, [[`${FAL_MODELS}?limit=100`, undefined], [`${FAL_MODELS}?limit=100&cursor=Mg`, undefined], [`${FAL_MODELS}?limit=100&cursor=Mg`, undefined]]);
  assert.deepEqual(time.waits, [56_000]);
});

test('a catalog still rate limited at the deadline, a failed page, or more with no cursor is an error, never a short list', async () => {
  const limited = clock();
  await assert.rejects(readCatalogPages({ fetch: async () => json({}, 429, { 'retry-after': '60' }), ...limited, deadlineMs: 150_000 }), /stayed rate limited past 2.5 minutes, after 0 models/);
  assert.deepEqual(limited.waits, [61_000, 61_000]);
  await assert.rejects(readCatalogPages({ fetch: async () => json({}, 503), ...clock() }), /answered 503/);
  await assert.rejects(readCatalogPages({ fetch: async () => json({ models: [], has_more: true }), ...clock() }), /named no cursor/);
  await assert.rejects(readCatalogPages({ fetch: async () => json({ data: [] }), ...clock() }), /no models list/);
});

test('prices are read on the key, 50 endpoints a request, by serve\'s own reading of an answer', async () => {
  const ids = Array.from({ length: 51 }, (_, i) => `fal-ai/m${i}`);
  const asked = [];
  const prices = await readPrices(ids, 'k-1', priceIn, {
    fetch: async (url, init) => {
      const named = new URL(url).searchParams.getAll('endpoint_id');
      asked.push([named.length, init.headers.authorization, new URL(url).origin + new URL(url).pathname]);
      return json({ prices: named.filter((id) => id !== 'fal-ai/m3').map((id) => ({ endpoint_id: id, unit_price: id === 'fal-ai/m5' ? 0 : 0.02, unit: id === 'fal-ai/m50' ? 'seconds' : 'images', currency: id === 'fal-ai/m4' ? 'EUR' : 'USD' })), has_more: false });
    },
    ...clock(),
  });
  assert.deepEqual(asked, [[50, 'Key k-1', FAL_PRICING], [1, 'Key k-1', FAL_PRICING]]);
  assert.equal(prices.size, 48, 'm3 has no price, m4 none in USD, m5 $0, which serve reads as none');
  assert.equal(prices.has('fal-ai/m5'), false);
  assert.deepEqual(prices.get('fal-ai/m0'), { unitPrice: 0.02, unit: 'images' });
  assert.deepEqual(prices.get('fal-ai/m50'), { unitPrice: 0.02, unit: 'seconds' });
  await assert.rejects(readPrices(ids, 'bad', priceIn, { fetch: async () => json({}, 401), ...clock() }), /answered 401/);
  await assert.rejects(readPrices(ids, 'k', priceIn, { fetch: async () => json({ prices: [], has_more: true }), ...clock() }), /has more and named no cursor/);
  await assert.rejects(readPrices(ids, 'k', priceIn, { fetch: async () => json({ prices: [], has_more: true, next_cursor: 'n' }), ...clock() }), /past 100 pages/);
  const paged = [json({ prices: [{ endpoint_id: 'fal-ai/m0', unit_price: 0.01, unit: 'images', currency: 'USD' }], has_more: true, next_cursor: 'p2' }), json({ prices: [{ endpoint_id: 'fal-ai/m1', unit_price: 0.03, unit: 'images', currency: 'USD' }], has_more: false })];
  const cursors = [];
  const both = await readPrices(['fal-ai/m0', 'fal-ai/m1'], 'k', priceIn, { fetch: async (url) => { cursors.push(new URL(url).searchParams.get('cursor')); return paged.shift(); }, ...clock() });
  assert.deepEqual([...both.keys()], ['fal-ai/m0', 'fal-ai/m1']);
  assert.deepEqual(cursors, [null, 'p2']);
});

test('serve\'s table names each endpoint with the units it prices it in, and the base its tiers were decided against', () => {
  const table = falTable();
  const of = (endpoint) => table.endpoints.find((entry) => entry.endpoint === endpoint);
  assert.deepEqual(of('fal-ai/veo3.1'), { endpoint: 'fal-ai/veo3.1', units: ['seconds'], base: 0.4, named: ['NAMED_LENGTH', 'RATE_TIERS'] });
  assert.deepEqual(of('fal-ai/sync-lipsync/v2'), { endpoint: 'fal-ai/sync-lipsync/v2', units: ['minutes'], base: 3, named: ['BY_INPUT_MEDIA', 'BILLING_STEP', 'RATE_TIERS'] });
  assert.deepEqual(of('fal-ai/elevenlabs/music'), { endpoint: 'fal-ai/elevenlabs/music', units: ['seconds', 'minutes'], named: ['NAMED_LENGTH', 'BILLING_STEP'] });
  assert.deepEqual(of('fal-ai/bytedance/omnihuman/v1.5'), { endpoint: 'fal-ai/bytedance/omnihuman/v1.5', units: ['seconds', 'minutes'], named: ['TALKING_HEADS', 'BILLING_STEP'] });
  assert.deepEqual(of('fal-ai/ffmpeg-api/compose'), { endpoint: 'fal-ai/ffmpeg-api/compose', units: ['seconds', 'minutes'], named: ['COMPOSE'] });
  assert.deepEqual(of('fal-ai/nano-banana-2'), { endpoint: 'fal-ai/nano-banana-2', units: ['images'], base: 0.08, named: ['RATE_TIERS'] });
  assert.deepEqual(of('fal-ai/kling-video/v3/pro/motion-control'), { endpoint: 'fal-ai/kling-video/v3/pro/motion-control', named: ['ONE_RATE'] });
  assert.deepEqual(of('fal-ai/kling-video/v3/turbo/pro/text-to-video'), { endpoint: 'fal-ai/kling-video/v3/turbo/pro/text-to-video', units: ['seconds'], base: 0.14, named: ['BOUNDED'] });
  assert.equal(new Set(table.endpoints.map((entry) => entry.endpoint)).size, table.endpoints.length, 'each endpoint once');
  assert.ok(table.families.includes('ideogram/v4'));
  assert.deepEqual(table.countedBefore, ['images', 'megapixels', 'audios', '1000 characters']);
});

const TABLE = {
  endpoints: [
    { endpoint: 'fal-ai/veo3.1', units: ['seconds'], base: 0.4, named: ['RATE_TIERS'] },
    { endpoint: 'fal-ai/veo3.1/fast', units: ['seconds'], base: 0.15, named: ['RATE_TIERS'] },
    { endpoint: 'fal-ai/ace-step', units: ['seconds', 'minutes'], named: ['NAMED_LENGTH'] },
    { endpoint: 'fal-ai/old-music', units: ['seconds', 'minutes'], named: ['NAMED_LENGTH'] },
  ],
  families: ['fal-ai/veo3.1', 'ideogram/v4'],
  countedBefore: ['images', 'megapixels', 'audios', '1000 characters'],
};
const day = (days) => new Date(NOW - days * 86_400_000).toISOString();
const MODELS = [
  { id: 'fal-ai/veo3.1', category: 'text-to-video', date: day(400) },
  { id: 'fal-ai/veo3.1/fast', category: 'text-to-video', retires_at: '2027-01-04T08:00:00.000Z', replacement: 'fal-ai/veo3.2/fast' },
  { id: 'fal-ai/veo3.1/ultra', category: 'text-to-video', date: day(2) },
  { id: 'fal-ai/ace-step', category: 'text-to-audio' },
  { id: 'ideogram/v4', category: 'text-to-image', date: day(1) },
  { id: 'ideogram/v4/fast', category: 'text-to-image' },
  { id: 'fal-ai/flux/schnell', category: 'text-to-image', date: day(900) },
  { id: 'fal-ai/flux-3/pro', category: 'text-to-image', date: day(NEW_DAYS - 1) },
  { id: 'fal-ai/flux-3/old', category: 'text-to-image', date: day(NEW_DAYS + 1) },
  { id: 'fal-ai/going', category: 'image-to-video', retires_at: '2026-12-31T08:00:00.000Z' },
  { id: 'fal-ai/meshy', category: 'image-to-3d', date: day(1) },
  { id: 'fal-ai/lora-trainer', category: 'text-to-image', training: true, date: day(1) },
];

test('the table against the catalog: retired, undecided in a family it decides part of, new, and what could be offered', () => {
  const diff = diffTable(TABLE, MODELS, NOW);
  assert.deepEqual(diff.retired, [
    { endpoint: 'fal-ai/veo3.1/fast', retires_at: '2027-01-04T08:00:00.000Z', replacement: 'fal-ai/veo3.2/fast' },
    { endpoint: 'fal-ai/old-music', gone: true },
  ]);
  assert.deepEqual(diff.undecided, ['fal-ai/veo3.1/ultra'], 'ideogram/v4 is decided as a whole family, not undecided');
  assert.deepEqual(diff.refusedFamilies, [{ family: 'ideogram/v4', count: 2 }]);
  assert.deepEqual(diff.fresh, ['fal-ai/flux-3/pro', 'fal-ai/veo3.1/ultra', 'ideogram/v4'], 'no 3D, training or named model; none past the window');
  assert.deepEqual(diff.offer.map((model) => model.id), ['fal-ai/flux/schnell', 'fal-ai/flux-3/pro', 'fal-ai/flux-3/old'], 'outside the families, not retiring, media only');
});

test('price shape: no price, another unit, or another base rate than the table decided', () => {
  const prices = new Map([
    ['fal-ai/veo3.1', { unit: 'seconds', unitPrice: 0.4 }],
    ['fal-ai/veo3.1/fast', { unit: 'seconds', unitPrice: 0.2 }],
    ['fal-ai/ace-step', { unit: 'compute seconds', unitPrice: 0.0005 }],
  ]);
  assert.deepEqual(priceShape(TABLE, prices), [
    { endpoint: 'fal-ai/veo3.1/fast', changes: ['$0.2 a unit, its tiers decided against $0.15'] },
    { endpoint: 'fal-ai/ace-step', changes: ['priced per `compute seconds`, decided per seconds or minutes'] },
    { endpoint: 'fal-ai/old-music', missing: true },
  ]);
  const offer = diffTable(TABLE, MODELS, NOW).offer;
  assert.equal(pricedOffers(offer, new Map([['fal-ai/flux/schnell', { unit: 'megapixels' }], ['fal-ai/flux-3/pro', { unit: 'compute seconds' }]]), TABLE.countedBefore), 1);
});

test('the report: what is listed keeps the issue open, a check not configured is said, a failed one is a failure', () => {
  const diff = diffTable(TABLE, MODELS, NOW);
  const listed = report({ table: TABLE, diff, readAt: '2026-12-07T06:41:00.000Z' });
  assert.equal(listed.behind, true);
  assert.equal(listed.failed, false);
  assert.equal(listed.offerable, 3);
  assert.match(listed.text, /`fal-ai\/veo3\.1\/fast`: retires 2027-01-04; fal names `fal-ai\/veo3\.2\/fast` in its place\./);
  assert.match(listed.text, /`fal-ai\/old-music`: fal's catalog no longer lists it\./);
  assert.match(listed.text, /refused under a cap until its rate is decided: `fal-ai\/veo3\.1\/ultra`\./);
  assert.match(listed.text, /Refused as whole families, by decision: `ideogram\/v4` \(2\)\./);
  assert.match(listed.text, /3 image, video or audio models/);
  assert.match(listed.text, /Skipped \(no FAL_KEY\)\./);
  assert.match(listed.text, /fal lists 3 image, video and audio models that the table does not name/);
  assert.doesNotMatch(listed.text, /fal prices/);

  const quiet = diffTable(TABLE, [MODELS[0], { ...MODELS[1], retires_at: undefined }, MODELS[3], { id: 'fal-ai/old-music' }], NOW);
  const current = report({ table: TABLE, diff: quiet, readAt: 'x', shape: [], priced: 0 });
  assert.deepEqual([current.behind, current.failed], [false, false]);
  assert.match(current.text, /Each of the table's 4 endpoints is priced in the unit, and at the base rate, the table decided\./);
  assert.match(current.text, /fal prices 0 of them/);

  const shaped = report({ table: TABLE, diff: quiet, readAt: 'x', shape: [{ endpoint: 'fal-ai/ace-step', changes: ['priced per `compute seconds`, decided per seconds or minutes'] }] });
  assert.equal(shaped.behind, true);
  assert.match(shaped.text, /- `fal-ai\/ace-step`: priced per `compute seconds`, decided per seconds or minutes\./);

  const broken = report({ table: TABLE, catalogFailed: 'the step that reads it wrote nothing', shape: { failed: 'fal\'s pricing API answered 401' } });
  assert.deepEqual([broken.behind, broken.failed, broken.offerable], [false, true, undefined]);
  assert.match(broken.text, /could not be read: the step that reads it wrote nothing\. Nothing below is checked against it\./);
  assert.match(broken.text, /The check failed \(fal's pricing API answered 401\)\./);
  assert.doesNotMatch(broken.text, /Could offer/);
});

test('the issue: opened or rewritten while anything is listed or a check failed, closed only when every check passes with nothing listed', () => {
  const runUrl = 'https://github.com/o/r/actions/runs/1';
  assert.deepEqual(issuePlan({ behind: false, text: 't', runUrl }), { action: 'none' });
  assert.deepEqual(issuePlan({ behind: false, text: 't', open: 7, runUrl }), { action: 'close', number: 7, body: `The daily fal model check ([run](${runUrl})) finds serve's fal table current with fal's catalog.` });
  const opened = issuePlan({ behind: true, text: 'the list', runUrl });
  assert.equal(opened.action, 'open');
  assert.match(opened.body, /A change to the table's prices, units or rates is a money change/);
  assert.match(opened.body, /\n\nthe list$/);
  assert.deepEqual(issuePlan({ behind: true, text: 't', open: 7, runUrl }).action, 'update');
  const failed = issuePlan({ behind: false, failed: true, text: 't', open: 7, runUrl });
  assert.equal(failed.action, 'update', 'a failed check never closes it');
  assert.match(failed.body, /could not finish/);
  assert.match(issuePlan({ behind: true, failed: true, text: 't', runUrl }).body, /More may be listed once they pass\./);
});

test('with FAL_KEY set, the script runs the price check: serve, which it imports, takes secret-named variables out of the environment', async () => {
  const { spawnSync } = await import('node:child_process');
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'fal-freshness-'));
  const catalog = join(dir, 'catalog.json');
  writeFileSync(catalog, JSON.stringify({ read_at: '2026-12-07T06:41:00.000Z', models: [{ id: 'fal-ai/flux/schnell', category: 'text-to-image' }] }));
  // fal's pricing API, faked in the child before the script loads: it says whether a key was sent, never the key.
  const fake = `globalThis.fetch = async (url, init) => { if (String(url).startsWith(${JSON.stringify(FAL_PRICING)})) process.stderr.write('pricing asked, keyed: ' + /^Key ./.test(init?.headers?.authorization ?? '') + '\\n'); return new Response(JSON.stringify({ prices: [], has_more: false }), { status: 200, headers: { 'content-type': 'application/json' } }); };`;
  const run = (env) => spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(fake)}`, new URL('./fal-freshness.mjs', import.meta.url).pathname, '--catalog', catalog], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });
  const keyed = run({ FAL_KEY: 'fal-test-key' });
  assert.equal(keyed.status, 0, keyed.stderr);
  assert.match(keyed.stderr, /pricing asked, keyed: true/);
  assert.doesNotMatch(keyed.stdout, /Skipped \(no FAL_KEY\)/);
  assert.ok(!keyed.stdout.includes('fal-test-key') && !keyed.stderr.includes('fal-test-key'), 'the key is never printed');
  const bare = run({});
  assert.equal(bare.status, 0, bare.stderr);
  assert.match(bare.stdout, /Skipped \(no FAL_KEY\)\./);
  assert.doesNotMatch(bare.stderr, /pricing asked/);
});

test('a batch fal answers 404 (an id it does not know) is asked again in halves: each unknown id is unpriced, every other read, within the deadline', async () => {
  const ids = Array.from({ length: 120 }, (_, i) => `fal-ai/m${i}`);
  const unknown = new Set(['fal-ai/m7', 'fal-ai/m8', 'fal-ai/m99']);
  let asked = 0;
  const fal = async (url) => {
    asked += 1;
    const named = new URL(url).searchParams.getAll('endpoint_id');
    if (named.some((id) => unknown.has(id))) return json({ detail: 'Not Found' }, 404);
    return json({ prices: named.map((endpoint_id) => ({ endpoint_id, unit_price: 0.01, unit: 'images', currency: 'USD' })), has_more: false });
  };
  const unpriced = new Set();
  const prices = await readPrices(ids, 'k', priceIn, { fetch: fal, ...clock(), unpriced });
  assert.deepEqual([...unpriced].sort(), [...unknown].sort());
  assert.equal(prices.size, 117);
  assert.ok(!['fal-ai/m7', 'fal-ai/m8', 'fal-ai/m99'].some((id) => prices.has(id)));
  assert.ok(asked < 40, `the halves ask a few times more, never once per id: ${asked}`);
  // Each request, the halves' too, within the deadline: a clock each request moves past it ends the read in words.
  let at = NOW;
  await assert.rejects(readPrices(ids, 'k', priceIn, { fetch: async (url) => { at += 60_000; return fal(url); }, now: () => at, wait: async () => {}, deadlineMs: 5 * 60_000 }), /was not read within 5 minutes/);
  // A 404 for every id alone is a wrong request, never all unpriced.
  await assert.rejects(readPrices(ids.slice(0, 5), 'k', priceIn, { fetch: async () => json({}, 404), ...clock(), unpriced: new Set() }), /answered 404 for each of the 5 ids alone/);
  // ...whether or not the caller asks for the unpriced ids.
  await assert.rejects(readPrices(ids.slice(0, 2), 'k', priceIn, { fetch: async () => json({}, 404), ...clock() }), /answered 404 for each of the 2 ids alone/);
  // A read that starts within the deadline and ends past it is late, never a success; each request has at most what is left.
  let now = 0;
  const signals = [];
  const slow = async (_url, init) => { signals.push(init.signal); now += 4 * 60_000; return json({ prices: [] }); };
  await assert.rejects(readPrices(['fal-ai/m0'], 'k', priceIn, { fetch: slow, now: () => now, wait: async () => {}, deadlineMs: 3 * 60_000 }), /was not read within 3 minutes/);
  assert.equal(signals.length, 1);
  // A request cut by the time left (its signal's timeout) past the deadline is late too.
  now = 0;
  const cut = async () => { now += 3 * 60_000; throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); };
  await assert.rejects(readPrices(['fal-ai/m0'], 'k', priceIn, { fetch: cut, now: () => now, wait: async () => {}, deadlineMs: 3 * 60_000 }), /was not read within 3 minutes/);
  // 404 on a later page is no unknown id: an error.
  const paged = [json({ prices: [], has_more: true, next_cursor: 'p2' }), json({}, 404)];
  await assert.rejects(readPrices(['fal-ai/m0'], 'k', priceIn, { fetch: async () => paged.shift(), ...clock() }), /answered 404/);
});

test('the report names an unpriced endpoint as unpriced, and counts the unpriced offers', () => {
  const table = { endpoints: [{ endpoint: 'fal-ai/a', named: [] }, { endpoint: 'fal-ai/b', named: [] }], families: [], countedBefore: ['images'] };
  const shape = priceShape(table, new Map([['fal-ai/b', { unit: 'images', unitPrice: 0.01 }]]), new Set(['fal-ai/a']));
  assert.deepEqual(shape, [{ endpoint: 'fal-ai/a', unpriced: true }]);
  const diff = { retired: [], undecided: [], refusedFamilies: [], fresh: [], offer: [{ id: 'fal-ai/x' }, { id: 'fal-ai/y' }] };
  const { text, behind } = report({ table, diff, readAt: '2026-12-07T12:00:00.000Z', shape, priced: 1, unpricedOffers: 1 });
  assert.equal(behind, true);
  assert.match(text, /- `fal-ai\/a`: unpriced: fal's pricing API does not know it \(404 for it alone\)\./);
  assert.match(text, /1 of them are unpriced: fal's pricing API does not know them \(404 for each alone\)\./);
});

test('per-second models with a length rule from fal\'s OpenAPI are counted, and a new one is not listed as new', async () => {
  const { falLengthRuleOf } = await import('../packages/serve/dist/fal-length-rule.js');
  const { readFileSync } = await import('node:fs');
  const docs = JSON.parse(readFileSync(new URL('../packages/serve/test/fixtures/fal-openapi.json', import.meta.url), 'utf8'));
  const read = async (id) => { if (!Object.hasOwn(docs, id)) throw new Error('404'); return docs[id]; };
  const ids = ['kling/v4/flash/text-to-video', 'kling/v4/text-to-video', 'fal-ai/not-recorded'];
  const readings = await lengthRules(ids, { read, ruleOf: falLengthRuleOf });
  assert.deepEqual(Object.fromEntries(readings), { 'kling/v4/flash/text-to-video': 'derived', 'kling/v4/text-to-video': 'refused', 'fal-ai/not-recorded': 'unread' });
  // Past the deadline, nothing more is read: each left is unread.
  let at = 0;
  const late = await lengthRules(ids, { read: async (id) => { at += 10; return read(id); }, ruleOf: falLengthRuleOf, now: () => at, deadlineMs: 5, concurrency: 1 });
  assert.deepEqual([...late.values()], ['derived', 'unread', 'unread']);

  const diff = { retired: [], undecided: [], refusedFamilies: [], fresh: ['fal-ai/flux-3/pro', 'kling/v4/flash/text-to-video'], offer: [] };
  const { diff: kept, lengths } = withLengths(diff, ids, readings);
  assert.deepEqual(kept.fresh, ['fal-ai/flux-3/pro']);
  assert.deepEqual(lengths, { perSecond: 3, derived: 1, refused: 1, unread: 1, freshDerived: 1 });
  const { text } = report({ table: TABLE, diff: { ...kept, offer: [{ id: 'x' }] }, readAt: 'x', shape: [], priced: 0, lengths });
  assert.match(text, /1 image, video or audio models: `fal-ai\/flux-3\/pro`\.\n1 more, priced per second, are not listed: fal's OpenAPI gives each a length rule serve prices it by\./);
  assert.match(text, /fal prices 3 of them per second: 1 have a length rule from fal's OpenAPI, so a job is priced at the duration it names; 1 have none and are refused under a cap; 1 could not be read\./);
  // Every new model priced per second with a rule: nothing new is listed, and nothing keeps the issue open for it.
  const quiet = withLengths({ ...diff, fresh: ['kling/v4/flash/text-to-video'] }, [], readings);
  const current = report({ table: TABLE, diff: { ...quiet.diff, retired: [], offer: [] }, readAt: 'x', shape: [], lengths: quiet.lengths });
  assert.equal(current.behind, false);
});


test('a token-billed endpoint whose model page no longer states its decided rates is listed, and the issue opens', async () => {
  const table = { endpoints: [{ endpoint: 'google/nano-banana-3', units: ['units'], base: 1, named: ['TOKEN_BILLED'], tokenRates: { input: 1.764, output: 8.823, image: 35.294 } }], families: ['google/nano-banana-3'], countedBefore: [] };
  const page = 'Input text and image tokens cost $1.764 per million tokens; output text and reasoning tokens cost $8.823 per million tokens; output image tokens cost $35.294 per million tokens.';
  assert.deepEqual(await tokenRatesShape(table, async () => page), []);
  const changed = await tokenRatesShape(table, async () => page.replace('$35.294', '$40.000'));
  assert.deepEqual(changed, [{ endpoint: 'google/nano-banana-3', missing: ['image $35.294'] }]);
  const extended = await tokenRatesShape(table, async () => page.replace('$1.764', '$1.7649'));
  assert.deepEqual(extended, [{ endpoint: 'google/nano-banana-3', missing: ['input $1.764'] }], 'a price fal extends by a digit is a change');
  assert.deepEqual(await tokenRatesShape(table, async () => page.replace('$8.823', '$8.8230')), [], 'the same price written with a zero more is no change');
  const whole = { ...table, endpoints: [{ ...table.endpoints[0], tokenRates: { input: 3 } }] };
  assert.deepEqual(await tokenRatesShape(whole, async () => 'Input costs $3.50 per million tokens.'), [{ endpoint: 'google/nano-banana-3', missing: ['input $3'] }]);
  const quiet = { retired: [], undecided: [], refusedFamilies: [], fresh: [], offer: [] };
  const listed = report({ table, diff: quiet, readAt: 'x', shape: [], tokens: changed });
  assert.equal(listed.behind, true);
  assert.match(listed.text, /`google\/nano-banana-3`: its page no longer states image \$35\.294 per million tokens/);
  const current = report({ table, diff: quiet, readAt: 'x', shape: [], tokens: [] });
  assert.equal(current.behind, false);
  assert.match(current.text, /Each of the table's 1 token-billed endpoints still states the rates the table decided/);
  const failed = report({ table, diff: quiet, readAt: 'x', shape: [], tokens: { failed: 'fal\'s model page answered 503' } });
  assert.equal(failed.failed, true);
});

test('offers fal prices in a unit serve can\'t count are grouped by unit, most first; counted, per-second and unpriced ones are not', () => {
  const offer = ['fal-ai/u2', 'fal-ai/u1', 'fal-ai/c1', 'fal-ai/m1', 'fal-ai/s1', 'fal-ai/img', 'fal-ai/none'].map((id) => ({ id }));
  const prices = new Map([
    ['fal-ai/u2', { unit: 'units' }], ['fal-ai/u1', { unit: 'units' }], ['fal-ai/c1', { unit: 'compute seconds' }],
    ['fal-ai/m1', { unit: 'minutes' }], ['fal-ai/s1', { unit: 'seconds' }], ['fal-ai/img', { unit: 'images' }],
  ]);
  assert.deepEqual(uncountedOffers(offer, prices, ['images', 'megapixels']), [
    { unit: 'units', ids: ['fal-ai/u1', 'fal-ai/u2'] },
    { unit: 'compute seconds', ids: ['fal-ai/c1'] },
    { unit: 'minutes', ids: ['fal-ai/m1'] },
  ]);
});

test('the report lists uncounted offers by unit, each capped, and counts offers with no price serve can hold', () => {
  const table = { endpoints: [], families: [], countedBefore: ['images'] };
  const diff = { retired: [], undecided: [], refusedFamilies: [], fresh: [], offer: [] };
  const many = Array.from({ length: UNCOUNTED_SHOWN + 2 }, (_, i) => `fal-ai/u${String(i).padStart(2, '0')}`);
  const { text } = report({ table, diff, readAt: '2026-12-10T06:00:00.000Z', shape: [], uncounted: [{ unit: 'units', ids: many }, { unit: 'minutes', ids: ['fal-ai/m1'] }], noPrice: 3 });
  assert.match(text, new RegExp(`fal prices ${many.length + 1} of them in a unit serve can't count before a job runs: a job on one is refused under a cap, and booked at an unknown cost without one`));
  assert.match(text, /- `units`: 10: `fal-ai\/u00`, .*`fal-ai\/u07`, and 2 more\./);
  assert.doesNotMatch(text, /fal-ai\/u08|<details>/);
  assert.match(text, /- `minutes`: 1: `fal-ai\/m1`\./);
  assert.match(text, /3 of them have no price serve can hold a job at/);
  assert.doesNotMatch(report({ table, diff, readAt: '2026-12-10T06:00:00.000Z', shape: [] }).text, /can't count before a job runs|no price serve can hold/);
});

test('however many uncounted offers fal adds, the report stays far inside an issue body\'s 65,536 characters', () => {
  const table = { endpoints: [], families: [], countedBefore: ['images'] };
  const diff = { retired: [], undecided: [], refusedFamilies: [], fresh: [], offer: [] };
  const uncounted = Array.from({ length: UNCOUNTED_UNITS + 30 }, (_, u) => ({
    unit: `unit ${u} ${'x'.repeat(30)}`,
    ids: Array.from({ length: 2000 }, (_, i) => `fal-ai/some-long-vendor-name/model-${u}-${i}/text-to-video`),
  }));
  const { text } = report({ table, diff, readAt: '2026-12-10T06:00:00.000Z', shape: [], uncounted });
  assert.ok(text.length < 20_000, `${text.length} characters`);
  assert.match(text, /- 30 more units, 60000 models\./);
});

test('a unit fal states outside letters, digits and spaces is never printed: it is grouped as unrecognised, in the issue and in price shape', () => {
  const evil = ['units\n- @someone <img src=x>', 'units`](https://example.com)', 'x'.repeat(41), ''];
  const offer = [...evil.map((_, i) => ({ id: `fal-ai/e${i}` })), { id: 'fal-ai/u1' }];
  const prices = new Map([...evil.map((unit, i) => [`fal-ai/e${i}`, { unit, unitPrice: 1 }]), ['fal-ai/u1', { unit: 'units', unitPrice: 1 }]]);
  const uncounted = uncountedOffers(offer, prices, ['images']);
  assert.deepEqual(uncounted, [{ unit: UNRECOGNISED_UNIT, ids: ['fal-ai/e0', 'fal-ai/e1', 'fal-ai/e2', 'fal-ai/e3'] }, { unit: 'units', ids: ['fal-ai/u1'] }]);
  const table = { endpoints: [{ endpoint: 'fal-ai/t', units: ['images'] }], families: [], countedBefore: ['images'] };
  const shape = priceShape(table, new Map([['fal-ai/t', { unit: evil[0], unitPrice: 1 }]]));
  assert.deepEqual(shape, [{ endpoint: 'fal-ai/t', changes: ['priced per an unrecognised unit, decided per images'] }]);
  const diff = { retired: [], undecided: [], refusedFamilies: [], fresh: [], offer: [] };
  const { text } = report({ table, diff, readAt: '2026-12-10T06:00:00.000Z', shape, uncounted });
  assert.match(text, /- Units fal states in text the report does not print: 4: /);
  assert.match(text, /- `units`: 1: `fal-ai\/u1`\./);
  for (const unit of evil.filter(Boolean)) assert.ok(!text.includes(unit), unit);
  assert.doesNotMatch(text, /@someone|<img|\]\(https/);
});

test('every offer is counted once: priced, per second, uncounted, unpriced or with no price serve can hold', () => {
  const offer = ['img', 'sec', 'units', 'odd', 'gone', 'eur'].map((id) => ({ id: `fal-ai/${id}` }));
  const prices = new Map([
    ['fal-ai/img', { unit: 'images', unitPrice: 0.01 }], ['fal-ai/sec', { unit: 'seconds', unitPrice: 0.1 }],
    ['fal-ai/units', { unit: 'units', unitPrice: 1 }], ['fal-ai/odd', { unit: 'units <b>', unitPrice: 1 }],
  ]);
  const unpriced = new Set(['fal-ai/gone']);
  const countedBefore = ['images', 'megapixels'];
  const priced = pricedOffers(offer, prices, countedBefore);
  const perSecond = offer.filter((model) => prices.get(model.id)?.unit === 'seconds').length;
  const uncounted = uncountedOffers(offer, prices, countedBefore).reduce((sum, one) => sum + one.ids.length, 0);
  const noPrice = noPriceOffers(offer, prices, unpriced);
  assert.deepEqual({ priced, perSecond, uncounted, unpriced: unpriced.size, noPrice }, { priced: 1, perSecond: 1, uncounted: 2, unpriced: 1, noPrice: 1 });
  assert.equal(priced + perSecond + uncounted + unpriced.size + noPrice, offer.length);
});

const samplePrice = (endpoint_id) => ({ endpoint_id, unit_price: 0.2, unit: 'seconds', currency: 'USD' });

for (const [name, read, progress] of [
  ['pricing', (options) => readPrices(['fal-ai/a'], 'k', priceIn, options), '0 of 1 endpoints'],
  ['catalog', readCatalogPages, '0 models'],
]) {
  test(`${name} retries transient responses and network failures on the same page`, async () => {
    for (const failure of [500, 502, 503, 504, new TypeError('fetch failed'), new DOMException('timeout', 'TimeoutError')]) {
      const time = clock();
      const urls = [];
      const result = await read({ ...time, fetch: async (url) => {
        urls.push(url);
        if (urls.length === 1) {
          if (failure instanceof Error) throw failure;
          return json({}, failure);
        }
        return json({ models: [{ endpoint_id: 'fal-ai/a' }], prices: [samplePrice('fal-ai/a')] });
      } });
      assert.deepEqual(urls, [urls[0], urls[0]]);
      assert.deepEqual(time.waits, [5000]);
      assert.deepEqual([...result], name === 'catalog' ? [{ id: 'fal-ai/a' }] : [['fal-ai/a', { unitPrice: 0.2, unit: 'seconds' }]]);
    }
  });

  test(`${name} reports progress after four 503s or one permanent error`, async () => {
    for (const status of [503, 401, 403, 501]) {
      const time = clock();
      let calls = 0;
      await assert.rejects(read({ ...time, fetch: async () => { calls++; return json({}, status); } }),
        new RegExp(`answered ${status}, after ${progress}`));
      assert.equal(calls, status === 503 ? 4 : 1);
      assert.deepEqual(time.waits, status === 503 ? [5000, 15000, 45000] : []);
    }
  });

  test(`${name} respects Retry-After and stops before a retry crosses the deadline`, async () => {
    const time = clock();
    await assert.rejects(read({ ...time, deadlineMs: 120_000, fetch: async () => json({}, 503, { 'retry-after': '70' }) }), /was not read within 2 minutes/);
    assert.deepEqual(time.waits, [70_000]);
  });
}

test('pricing progress includes completed endpoints without a price', async () => {
  let calls = 0;
  await assert.rejects(readPrices(Array.from({ length: 51 }, (_, i) => `fal-ai/m${i}`), 'k', priceIn, {
    ...clock(), fetch: async () => ++calls === 1 ? json({ prices: [] }) : json({}, 503),
  }), /answered 503, after 50 of 51 endpoints/);
  assert.equal(calls, 5);
});

async function checkPrices(fetch, time = clock()) {
  const diff = diffTable(TABLE, MODELS, NOW);
  const checks = await pricingChecks(TABLE, diff, 'k', { priceIn }, { fetch, ...time });
  return report({ table: TABLE, readAt: day(0), ...checks });
}

test('Could offer reports a failed read alongside a changed table price', async () => {
  const batches = [];
  const result = await checkPrices(async (url) => {
    const ids = new URL(url).searchParams.getAll('endpoint_id');
    batches.push(ids);
    return batches.length === 1 ? json({ prices: ids.map(samplePrice) }) : json({}, 503);
  });
  assert.deepEqual(batches[0], ['fal-ai/veo3.1', 'fal-ai/veo3.1/fast', 'fal-ai/ace-step']);
  assert.deepEqual(batches.slice(1), Array(4).fill(['fal-ai/flux/schnell', 'fal-ai/flux-3/pro', 'fal-ai/flux-3/old', 'fal-ai/veo3.1/ultra', 'ideogram/v4']));
  assert.equal(result.failed, true);
  assert.match(result.text, /## Price shape[^#]*\$0.2 a unit, its tiers decided against \$0.4/);
  assert.match(result.text, /## Could offer[^#]*offers' prices could not be read[^#]*answered 503/);
});

test('Price shape reports a table failure and each read rejects all lone 404s', async () => {
  for (const status of [401, 404]) {
    const result = await checkPrices(async () => json({}, status));
    assert.equal(result.failed, true);
    assert.match(result.text, new RegExp(`## Price shape[^#]*The check failed .*answered ${status}`));
  }
  let calls = 0;
  const result = await checkPrices(async () => ++calls === 1 ? json({ prices: [] }) : json({}, 404));
  assert.equal(result.failed, true);
  assert.match(result.text, /## Could offer[^#]*answered 404 for each of the 5 ids alone/);
});

test('table and offer requests share 25 minutes including retries', async () => {
  const time = clock();
  let calls = 0;
  const result = await checkPrices(async () => {
    if (++calls === 1) return json({}, 429, { 'retry-after': '1495' });
    return calls === 2 ? json({ prices: [] }) : json({}, 503);
  }, time);
  assert.equal(calls, 3);
  assert.deepEqual(time.waits, [1496000]);
  assert.equal(result.failed, true);
  assert.match(result.text, /## Could offer[^#]*was not read within 25 minutes, after 0 of 5 endpoints/);
});

test('offer counts and fresh model length rules use the second price read', async () => {
  const offer = ['image', 'video', 'other', 'missing', 'unknown'].map((name) => ({ id: `fal-ai/${name}` }));
  const diff = { retired: [], offer, fresh: ['fal-ai/video', 'fal-ai/family/new', 'fal-ai/missing'] };
  const documents = [];
  const checks = await pricingChecks(TABLE, diff, 'k', {
    priceIn, derivesLength: () => true, falRateDecided: () => true,
    readFalOpenApi: () => async (id) => { documents.push(id); return {}; },
    falLengthRuleOf: () => ({ rule: {} }),
  }, {
    ...clock(),
    fetch: async (url) => {
      const ids = new URL(url).searchParams.getAll('endpoint_id');
      if (ids.includes('fal-ai/unknown')) return json({}, 404);
      const prices = ids.filter((id) => id !== 'fal-ai/missing').map((id) => {
        const unit = id === 'fal-ai/image' ? 'images' : id === 'fal-ai/other' ? 'minutes' : 'seconds';
        return { ...samplePrice(id), unit };
      });
      return json({ prices });
    },
  });
  assert.deepEqual([checks.priced, checks.unpricedOffers, checks.noPrice], [1, 1, 1]);
  assert.deepEqual(checks.uncounted, [{ unit: 'minutes', ids: ['fal-ai/other'] }]);
  assert.deepEqual(documents, ['fal-ai/video', 'fal-ai/family/new']);
  assert.deepEqual(checks.lengths, { perSecond: 1, derived: 1, refused: 0, unread: 0, freshDerived: 2 });
  assert.deepEqual(checks.diff.fresh, ['fal-ai/missing']);
});

test('table batches exclude only endpoints missing from a complete catalog', async () => {
  const endpoints = Array.from({ length: 101 }, (_, i) => ({ endpoint: `fal-ai/m${i}`, units: ['seconds'], base: 0.2 }));
  const table = { ...TABLE, endpoints };
  const ids = endpoints.map((entry) => entry.endpoint);
  const listed = ids.slice(1, 100);
  const models = listed.map((id) => ({ id }));
  models[0].retires_at = day(-1);
  const diff = diffTable(table, models, NOW);
  const batches = [];
  const fetch = async (url) => {
    const batch = new URL(url).searchParams.getAll('endpoint_id');
    batches.push(batch);
    return json({ prices: batch.map(samplePrice) });
  };
  const readers = { priceIn, readFalOpenApi: () => async () => assert.fail('no offers') };
  const checks = await pricingChecks(table, diff, 'k', readers, { ...clock(), fetch });
  assert.deepEqual(batches, [listed.slice(0, 50), listed.slice(50)]);
  const { text, failed } = report({ table, readAt: day(0), ...checks });
  assert.equal(failed, false);
  assert.match(text, /### Retired[^#]*`fal-ai\/m0`[^#]*`fal-ai\/m100`/);
  const shape = text.split('## Price shape')[1].split('##')[0];
  assert.match(shape, /2 endpoints.*catalog no longer lists/);
  assert.match(shape, /99 .*endpoints.*priced/);
  assert.doesNotMatch(shape, /101 endpoints|fal-ai\/m/);

  batches.length = 0;
  const fallback = await pricingChecks(table, undefined, 'k', readers, { ...clock(), fetch });
  assert.deepEqual(batches, [ids.slice(0, 50), ids.slice(50, 100), ids.slice(100)]);
  assert.match(report({ table, catalogFailed: 'unavailable', ...fallback }).text, /Each of the table's 101 endpoints/);
});

test('a failure starting the length read preserves the table result and fails the report', async () => {
  const diff = diffTable(TABLE, MODELS, NOW);
  const checks = await pricingChecks(TABLE, diff, 'k', {
    priceIn, derivesLength: () => true, falRateDecided: () => true,
    readFalOpenApi: () => { throw new Error('length reader unavailable'); },
  }, {
    ...clock(),
    fetch: async (url) => json({ prices: new URL(url).searchParams.getAll('endpoint_id').map(samplePrice) }),
  });
  const result = report({ table: TABLE, readAt: day(0), ...checks });
  assert.equal(result.failed, true);
  assert.match(result.text, /## Price shape[^#]*\$0.2 a unit, its tiers decided against \$0.4/);
  assert.match(result.text, /## Could offer[^#]*length reader unavailable/);
  assert.deepEqual(checks.diff.fresh, diff.fresh);
});
