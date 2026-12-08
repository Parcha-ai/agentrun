import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';
import { catalogPrice, catalogPrices } from '../packages/serve/dist/model.js';
import { catalogIds, checkVendors, diffCatalogs, diffOpenRouter, diffVendor, fetchOpenRouter, gatewayIds, gatewayModels, issuePlan, modelKey, OPENROUTER_VENDORS, readCatalog, readOpenRouter, report, unpricedOnGateway, VENDORS } from './model-freshness.mjs';

test('a catalog is each provider\'s chat ids, sorted; an image or classifier model is no chat model', () => {
  assert.deepEqual(catalogIds([
    { provider: 'openai', id: 'gpt-6.2-sol' }, { provider: 'openai', id: 'gpt-6.1-terra' },
    { provider: 'openai', id: 'gpt-image-2', type: 'image' }, { provider: 'xai', id: 'grok-4.7', type: 'chat' },
  ]), { openai: ['gpt-6.1-terra', 'gpt-6.2-sol'], xai: ['grok-4.7'] });
});

test('a newer catalog is told per provider, by the ids it adds and drops; an unchanged provider is not named', () => {
  assert.deepEqual(diffCatalogs(
    { anthropic: ['claude-opus-5-5'], openai: ['gpt-6.1-sol', 'o1'], xai: ['grok-4.7'] },
    { anthropic: ['claude-opus-5-5'], openai: ['gpt-6.1-sol', 'gpt-6.3-sol'], deepseek: ['deepseek-v5'] },
  ), { deepseek: { added: ['deepseek-v5'], removed: [] }, openai: { added: ['gpt-6.3-sol'], removed: ['o1'] }, xai: { added: [], removed: ['grok-4.7'] } });
});

test('a vendor\'s own list against the catalog: what it serves unlisted, and what the catalog lists that it no longer serves', () => {
  assert.deepEqual(diffVendor(['grok-4.6', 'grok-4.7'], ['grok-4.7', 'grok-4.8']), { unlisted: ['grok-4.8'], gone: ['grok-4.6'] });
});

test('a vendor\'s models that are no chat model, and its dated snapshots, are never unlisted: OpenAI\'s /v1/models names them all', () => {
  const served = ['gpt-6.1-sol', 'gpt-6.3-sol', 'gpt-4o-2024-08-06', 'text-embedding-3-small', 'tts-1-hd', 'whisper-1', 'dall-e-3', 'gpt-image-2', 'omni-moderation-latest', 'gpt-4o-realtime-preview', 'gpt-4o-mini-transcribe', 'gpt-4o-search-preview', 'sora-2', 'davinci-002'];
  assert.deepEqual(diffVendor(['gpt-6.1-sol'], served), { unlisted: ['gpt-6.3-sol'], gone: [] });
});

test('a gateway model is unpriced where serve\'s own lookup finds no metered price: a $0 entry is none, a version spelled the other way is one', async () => {
  const prices = await catalogPrices();
  const priceOf = id => catalogPrice(prices, id, undefined);
  assert.ok(prices.has('big-pickle') && !priceOf('big-pickle'), 'the catalog lists big-pickle at $0 alone');
  assert.ok(!prices.has('gpt-6-1-sol') && priceOf('gpt-6-1-sol'), 'serve prices gpt-6-1-sol as gpt-6.1-sol');
  assert.deepEqual(unpricedOnGateway(['claude-sonnet-5-5', 'gemini-4-neon', 'gpt-6-1-sol', 'big-pickle', 'grep-fast', 'grep-fast'], priceOf), ['big-pickle', 'grep-fast']);
});

test('the latest catalog\'s JSON gives a version and lists of ids, or is refused', () => {
  assert.deepEqual(readCatalog({ latest: '1.9.0', ids: { xai: ['grok-4.8', 'grok-4.7'] }, extra: 'ignored' }), { latest: '1.9.0', ids: { xai: ['grok-4.7', 'grok-4.8'] } });
  assert.throws(() => readCatalog({ latest: '1.9.0; rm -rf /', ids: {} }), /names no version/);
  assert.throws(() => readCatalog({ latest: '1.9.0', ids: [] }), /lists no ids/);
  assert.throws(() => readCatalog({ latest: '1.9.0', ids: { xai: [{ id: 'grok' }] } }), /xai ids are not a list of ids/);
  assert.throws(() => readCatalog(null), /names no version/);
});

test('the report says what is behind; a source not checked is named, never counted behind', () => {
  const current = report({ pinned: '1.8.0', latest: '1.8.0', vendors: { openai: { skipped: 'no OPENAI_API_KEY' }, xai: { unlisted: [], gone: [] } } });
  assert.equal(current.behind, false);
  assert.match(current.text, /pins @earendil-works\/pi-ai 1\.8\.0, npm's latest/);
  assert.match(current.text, /\*\*openai\*\*: not checked \(no OPENAI_API_KEY\)/);
  assert.match(current.text, /Not checked \(no MODEL_GATEWAY_URL\)/);
  const behind = report({ pinned: '1.8.0', latest: '1.9.0', release: { openai: { added: ['gpt-6.3-sol'], removed: [] } }, gateway: { count: 3, unpriced: ['grep-fast'] } });
  assert.equal(behind.behind, true);
  assert.match(behind.text, /npm's latest is 1\.9\.0/);
  assert.match(behind.text, /\*\*openai\*\*: adds `gpt-6\.3-sol`/);
  assert.match(behind.text, /no metered price for 1, so a run on one is unpriced/);
  assert.equal(behind.failed, false);
  const many = report({ pinned: '1.8.0', latest: '1.9.0', release: { openrouter: { added: Array.from({ length: 45 }, (_, i) => `m-${i}`), removed: [] } } });
  assert.match(many.text, /and 5 more/);
});

test('one issue: opened when behind, rewritten while open, closed once current, left alone when there is none', () => {
  assert.deepEqual(issuePlan({ behind: false, text: '', open: undefined }), { action: 'none' });
  assert.equal(issuePlan({ behind: false, text: '', open: 12 }).action, 'close');
  assert.equal(issuePlan({ behind: true, text: 'x', open: undefined }).action, 'open');
  const update = issuePlan({ behind: true, text: '## pi-ai', open: 12, runUrl: 'https://example.test/run' });
  assert.deepEqual([update.action, update.number], ['update', 12]);
  assert.match(update.body, /\(\[run\]\(https:\/\/example\.test\/run\)\)/);
  assert.match(update.body, /## pi-ai$/);
});

test('a configured check that fails is no check that passed: the report says it failed, and the issue stays open with it', () => {
  const failing = report({ pinned: '1.8.0', latest: '1.8.0', vendors: { openai: { failed: 'api.openai.com answered 429' }, xai: { skipped: 'no XAI_API_KEY' } }, gateway: { failed: 'gateway.test answered 401' } });
  assert.deepEqual([failing.behind, failing.failed], [false, true]);
  assert.match(failing.text, /\*\*openai\*\*: the check failed \(api\.openai\.com answered 429\)/);
  assert.match(failing.text, /\*\*xai\*\*: not checked \(no XAI_API_KEY\)/);
  assert.match(failing.text, /## Model gateway\nThe check failed \(gateway\.test answered 401\)/);
  const unread = report({ pinned: '1.8.0', catalogFailed: 'the job that reads it wrote nothing' });
  assert.deepEqual([unread.behind, unread.failed], [false, true]);
  assert.match(unread.text, /npm's latest could not be read: the job that reads it wrote nothing/);
  const kept = issuePlan({ ...failing, open: 12 });
  assert.deepEqual([kept.action, kept.number], ['update', 12]);
  assert.match(kept.body, /could not finish, so whether serve's model list is current is not known/);
  assert.equal(issuePlan({ ...failing, open: undefined }).action, 'open');
  assert.match(issuePlan({ behind: true, failed: true, text: '', open: 12 }).body, /behind\. Bump .* Some of its configured checks failed; each failure is below\. More may be behind\./);
  assert.equal(issuePlan({ behind: false, failed: false, text: '', open: 12 }).action, 'close', 'closed once every configured check passes');
});

test('a gateway with no /model/info: its /v1/models, which names no mode, is read less its embedding, speech, image and other non-chat models', async () => {
  const real = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    if (String(url).endsWith('/model/info')) return new Response('{}', { status: 404 });
    const ids = ['gpt-6.2', 'openai/whisper-1', 'openai/text-embedding-3-small', 'dall-e-3', 'openai/gpt-4o-mini-tts', 'anthropic/claude-opus-5-5'];
    return new Response(JSON.stringify({ data: ids.map(id => ({ id })) }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    assert.deepEqual(await gatewayIds('https://gw.example/v1', 'k'), ['gpt-6.2', 'anthropic/claude-opus-5-5']);
    assert.deepEqual(asked, ['https://gw.example/model/info', 'https://gw.example/v1/models']);
  } finally {
    globalThis.fetch = real;
  }
});

// OpenRouter's /api/v1/models, trimmed to the fields the check reads (as the reading job writes it). Per-token USD strings.
const NOW = Date.UTC(2026, 11, 8, 12);
const DAY = 86_400;
const ago = days => Math.floor(NOW / 1000) - days * DAY;
const orModel = (id, days, prompt, completion, { open = false, out = ['text'] } = {}) => ({ id, created: ago(days), is_open_weight: open, pricing: { prompt, completion }, architecture: { output_modalities: out } });
const OPENROUTER = {
  data: [
    orModel('meta/muse-ember', 29, '0.0000001', '0.0000005'),
    orModel('meta/muse-ember-1.1', 1, '0.0000001', '0.0000005'),
    orModel('anthropic/claude-opus-5.5', 2, '0.000004', '0.00002'),
    orModel('google/gemini-4-neon-preview-11-2026', 3, '0.000003', '0.000015'),
    orModel('openai/gpt-6.3-sol-20261201', 4, '0.000002', '0.00001'),
    orModel('qwen/qwen4-35b-a3b:tee', 1, '0.0000002', '0.0000008', { open: true }),
    orModel('qwen/qwen4-35b-a3b', 1, '0.0000001', '0.0000004', { open: true }),
    orModel('stealth/tinsel-alpha', 0, '0', '0'),
    orModel('google/gemini-omni-1.2-flash', 2, '0.000001', '0.000004', { out: ['text', 'image'] }),
    orModel('x-ai/grok-4.8', 20, '0.000002', '0.000006'),
    orModel('openai/gpt-5.6-sol', 60, '0.0000055', '0.000033'),
    orModel('z-ai/glm-5.1', 90, '0.00000085', '0.0000027', { open: true }),
    orModel('~anthropic/claude-fable-latest', 40, '0.000008', '0.00004'),
    orModel('deepseek/deepseek-flash', 50, '0.000000303', '0.0000012'),
    orModel('openrouter/auto', 300, '-1', '-1'),
    orModel('particle-ai/particle-2', 2, '0.000001', '0.000002'),
    orModel('aion-labs/aion-3', 200, '0.000002', '0.000002'),
  ],
};
const CATALOG = {
  anthropic: ['claude-opus-5-5'], google: ['gemini-4-neon'], meta: ['muse-ember-1.0'], openai: ['gpt-6.1-sol'], deepseek: ['deepseek-flash'],
  openrouter: ['meta/muse-ember', 'openai/gpt-5.6-sol', 'z-ai/glm-5.1', '~anthropic/claude-fable-latest', 'deepseek/deepseek-flash', 'aion-labs/aion-3'],
};
const COSTS = {
  'meta/muse-ember': { input: 0.1, output: 0.5 }, 'openai/gpt-5.6-sol': { input: 5, output: 30 }, 'z-ai/glm-5.1': { input: 1.4, output: 4.4 },
  '~anthropic/claude-fable-latest': { input: 8, output: 40 }, 'deepseek/deepseek-flash': { input: 0.3, output: 1.2 },
  'aion-labs/aion-3': { input: 1, output: 2 },
};

test('OpenRouter\'s answer is read as ids, dates and per-1M prices; a router\'s -1 is no fixed price', () => {
  const models = readOpenRouter(OPENROUTER);
  assert.equal(models.length, OPENROUTER.data.length);
  assert.deepEqual(models.find(m => m.id === 'meta/muse-ember'), { id: 'meta/muse-ember', created: ago(29), chat: true, openWeight: false, input: 0.1, output: 0.5 });
  assert.deepEqual(models.find(m => m.id === 'openrouter/auto').input, null);
  assert.equal(models.find(m => m.id === 'google/gemini-omni-1.2-flash').chat, false);
});

test('a malformed OpenRouter answer is refused whole, and what it says is never repeated', () => {
  const bad = (change) => { const body = structuredClone(OPENROUTER); change(body.data[1]); return body; };
  assert.throws(() => readOpenRouter(null), /lists no models/);
  assert.throws(() => readOpenRouter({ data: [] }), /lists no models/);
  assert.throws(() => readOpenRouter({ data: Array.from({ length: 5001 }, () => OPENROUTER.data[0]) }), /more than 5000 models/);
  assert.throws(() => readOpenRouter(bad(m => { m.id = 'meta/muse ember](https://evil.test)'; })), error => /model 2 has no valid id/.test(error.message) && !/evil/.test(error.message));
  assert.throws(() => readOpenRouter(bad(m => { m.id = 'no-vendor'; })), /model 2 has no valid id/);
  assert.throws(() => readOpenRouter(bad(m => { m.pricing.prompt = '-0.5'; })), /meta\/muse-ember-1\.1 has no valid price/);
  assert.throws(() => readOpenRouter(bad(m => { m.pricing.completion = 'Infinity'; })), /no valid price/);
  assert.throws(() => readOpenRouter(bad(m => { m.pricing.prompt = 1e-7; })), /no valid price/);
  assert.throws(() => readOpenRouter(bad(m => { delete m.pricing; })), /no valid price/);
  assert.throws(() => readOpenRouter(bad(m => { m.created = 'yesterday'; })), /no valid date/);
  assert.throws(() => readOpenRouter(bad(m => { m.created = NOW * 1000; })), /no valid date/, 'a date in microseconds cannot be printed');
  assert.equal(readOpenRouter(bad(m => { m.created = 1e10; })).length, OPENROUTER.data.length, 'the year 2286 can');
  assert.throws(() => readOpenRouter(bad(m => { m.architecture.output_modalities = 'text'; })), /no valid output/);
});

test('OpenRouter\'s new models: listed in the last 8 days, from a vendor the catalog covers, chat, under an id the catalog lacks however it is spelled', () => {
  const { added } = diffOpenRouter(readOpenRouter(OPENROUTER), CATALOG, COSTS, NOW);
  assert.deepEqual(added.map(m => m.id), ['meta/muse-ember-1.1', 'openai/gpt-6.3-sol-20261201', 'particle-ai/particle-2', 'qwen/qwen4-35b-a3b']);
  assert.deepEqual(added[0], { id: 'meta/muse-ember-1.1', created: ago(1), input: 0.1, output: 0.5 });
});

test('an id is matched across spellings: vendor prefix, dots or dashes, a preview or dated suffix, a variant', () => {
  assert.equal(modelKey('anthropic/claude-opus-5.5'), modelKey('claude-opus-5-5'));
  assert.equal(modelKey('google/gemini-4-neon-preview-11-2026'), modelKey('gemini-4-neon'));
  assert.equal(modelKey('~openai/gpt-6.1-sol-20261101:batch'), modelKey('gpt-6.1-sol'));
  assert.equal(modelKey('minimax/MiniMax-M3'), modelKey('minimax-m3'));
  assert.notEqual(modelKey('meta/muse-ember-1.1'), modelKey('muse-ember-1.0'));
});

test('the vendors OpenRouter is read for are data, and each maps to providers the pinned catalog has', async () => {
  const { builtinModels } = await import('../node_modules/@earendil-works/pi-ai/dist/providers/all.js');
  const providers = new Set(builtinModels().getModels().map(m => m.provider));
  for (const prefix of ['anthropic', 'openai', 'google', 'x-ai', 'deepseek', 'meta', 'mistralai', 'moonshotai', 'z-ai', 'minimax', 'qwen', 'particle-ai']) assert.ok(OPENROUTER_VENDORS[prefix], prefix);
  for (const [prefix, list] of Object.entries(OPENROUTER_VENDORS)) for (const provider of list) assert.ok(providers.has(provider), `${prefix} maps to ${provider}, which the pinned catalog lacks`);
  assert.ok(providers.has('openrouter'));
});

test('a catalog model OpenRouter prices otherwise is told with both prices per 1M, from any vendor; an open-weight model, priced by its host, is not compared', () => {
  const { repriced } = diffOpenRouter(readOpenRouter(OPENROUTER), CATALOG, COSTS, NOW);
  assert.deepEqual(repriced, [
    { id: 'aion-labs/aion-3', listed: { input: 2, output: 2 }, catalog: { input: 1, output: 2 } },
    { id: 'openai/gpt-5.6-sol', listed: { input: 5.5, output: 33 }, catalog: { input: 5, output: 30 } },
  ]);
});

test('the report lists OpenRouter\'s new and repriced models, one line each, with the price per 1M tokens and a link', () => {
  const openrouter = diffOpenRouter(readOpenRouter(OPENROUTER), CATALOG, COSTS, NOW);
  const { behind, failed, text } = report({ pinned: '1.8.0', latest: '1.8.0', openrouter });
  assert.deepEqual([behind, failed], [true, false]);
  assert.match(text, /^## OpenRouter\n/);
  assert.match(text, /^- `meta\/muse-ember-1\.1`: \$0\.1 in, \$0\.5 out per 1M tokens, listed 2026-12-07\. https:\/\/openrouter\.ai\/meta\/muse-ember-1\.1$/m);
  assert.match(text, /^- `openai\/gpt-5\.6-sol`: OpenRouter \$5\.5 in, \$33 out per 1M tokens; the catalog \$5 in, \$30 out\. https:\/\/openrouter\.ai\/openai\/gpt-5\.6-sol$/m);
  const current = report({ pinned: '1.8.0', latest: '1.8.0', openrouter: { added: [], repriced: [] } });
  assert.deepEqual([current.behind, current.failed], [false, false]);
  assert.match(current.text, /## OpenRouter\nNo new model in the last 8 days that serve's catalog lacks, and every catalog model it prices is at the catalog's price\./);
});

test('an OpenRouter read that fails is a failed check, never nothing new: the issue stays open with the failure', async () => {
  const failing = report({ pinned: '1.8.0', latest: '1.8.0', openrouter: { failed: 'openrouter.ai answered 503' } });
  assert.deepEqual([failing.behind, failing.failed], [false, true]);
  assert.match(failing.text, /## OpenRouter\nThe check failed \(openrouter\.ai answered 503\)\./);
  assert.equal(issuePlan({ ...failing, open: 12 }).action, 'update');
  const real = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response('busy', { status: 503 });
    await assert.rejects(fetchOpenRouter(), /openrouter\.ai answered 503/);
    globalThis.fetch = async () => new Response('{"data":', { status: 200 });
    await assert.rejects(fetchOpenRouter(), /not JSON/);
    globalThis.fetch = async () => new Response('x'.repeat(2048), { status: 200 });
    await assert.rejects(fetchOpenRouter({ maxBytes: 1024 }), /more than 1024 bytes/);
    globalThis.fetch = async (url, init) => { assert.ok(init.signal, 'the read has a deadline'); assert.equal(init.headers, undefined, 'the read sends no credential'); return new Response(JSON.stringify(OPENROUTER), { status: 200 }); };
    assert.equal((await fetchOpenRouter()).length, OPENROUTER.data.length);
  } finally {
    globalThis.fetch = real;
  }
});

test('the workflow runs daily; OpenRouter and npm are read in a job with no secret and no write permission, and only their JSON reaches the job with keys', () => {
  const workflow = parse(readFileSync(new URL('../.github/workflows/model-freshness.yml', import.meta.url), 'utf8'));
  const [cron] = workflow.on.schedule.map(s => s.cron.trim().split(/\s+/));
  assert.deepEqual(cron.slice(2), ['*', '*', '*'], 'every day');
  assert.match(workflow.name, /daily/i);
  const reads = Object.entries(workflow.jobs).filter(([, job]) => job.steps.some(step => /--openrouter-out/.test(step.run ?? '')));
  assert.equal(reads.length, 1);
  const [readsId, readsJob] = reads[0];
  assert.deepEqual(readsJob.permissions, { contents: 'read' });
  assert.doesNotMatch(JSON.stringify(readsJob), /secrets\.|github\.token|GH_TOKEN/);
  assert.ok(readsJob.steps.filter(step => /actions\/checkout/.test(step.uses ?? '')).every(step => step.with?.['persist-credentials'] === false));
  const orStep = readsJob.steps.find(step => /--openrouter-out/.test(step.run ?? ''));
  assert.match(String(orStep.if), /!cancelled\(\)/, 'read even when npm\'s read failed');
  const keyed = Object.entries(workflow.jobs).filter(([, job]) => /secrets\./.test(JSON.stringify(job)));
  for (const [id, job] of keyed) {
    assert.notEqual(id, readsId);
    assert.ok([job.needs].flat().includes(readsId));
    assert.doesNotMatch(JSON.stringify(job), /--openrouter-out|--catalog-out/);
    assert.match(job.steps.at(-1).run, /--openrouter "\$RUNNER_TEMP\/[^"]+\.json"/);
  }
});

const FRESHNESS_SECRETS = ['ANTHROPIC', 'OPENAI', 'GEMINI', 'XAI', 'DEEPSEEK', 'META', 'GROQ', 'CEREBRAS', 'FIREWORKS', 'BASETEN'].map(v => `MODEL_FRESHNESS_${v}_API_KEY`);

test('each vendor reads its own model list with its key as a Bearer token, at the base its API serves', async () => {
  const expected = {
    meta: 'https://api.meta.ai/v1/models', groq: 'https://api.groq.com/openai/v1/models', cerebras: 'https://api.cerebras.ai/v1/models',
    fireworks: 'https://api.fireworks.ai/inference/v1/models', baseten: 'https://inference.baseten.co/v1/models',
  };
  const real = globalThis.fetch;
  try {
    for (const [vendor, url] of Object.entries(expected)) {
      assert.equal(VENDORS[vendor].key, `${vendor.toUpperCase()}_API_KEY`);
      let asked;
      globalThis.fetch = async (u, init) => { asked = { url: String(u), init }; return new Response(JSON.stringify({ object: 'list', data: [{ id: 'm-1' }, { id: 'org/m-2' }] }), { status: 200 }); };
      assert.deepEqual(await VENDORS[vendor].list('sk-test'), ['m-1', 'org/m-2']);
      assert.equal(asked.url, url);
      assert.deepEqual(asked.init.headers, { authorization: 'Bearer sk-test' });
      assert.ok(asked.init.signal);
    }
  } finally {
    globalThis.fetch = real;
  }
});

test('a vendor with no key is not checked, a 401 is a failed check, and an id that is not one fails it too', async () => {
  const real = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => (String(url).includes('groq') ? new Response('{"error":"Invalid API Key"}', { status: 401 }) : new Response(JSON.stringify({ data: [{ id: 'gpt-oss-120b' }, { id: 'qwen-3.9-32b' }] }), { status: 200 }));
    const vendors = await checkVendors({ env: { GROQ_API_KEY: 'bad', CEREBRAS_API_KEY: 'k' }, catalog: { groq: ['openai/gpt-oss-120b'], cerebras: ['gpt-oss-120b', 'qwen-3.8-27b'] } });
    assert.deepEqual(vendors.meta, { skipped: 'no META_API_KEY' });
    assert.deepEqual(vendors.groq, { failed: 'api.groq.com answered 401' });
    assert.deepEqual(vendors.cerebras, { against: 'catalog', unlisted: ['qwen-3.9-32b'], gone: ['qwen-3.8-27b'] });
    const text = report({ pinned: '1.8.0', latest: '1.8.0', vendors }).text;
    assert.match(text, /\*\*groq\*\*: the check failed \(api\.groq\.com answered 401\)/);
    assert.match(text, /\*\*meta\*\*: not checked \(no META_API_KEY\)/);
    globalThis.fetch = async () => new Response(JSON.stringify({ data: [{ id: 'fine' }, { id: 'evil](https://x.test) @someone' }] }), { status: 200 });
    const odd = await checkVendors({ env: { BASETEN_API_KEY: 'k' }, catalog: {} });
    assert.ok(odd.baseten.failed && !/evil|someone/.test(odd.baseten.failed), odd.baseten.failed);
  } finally {
    globalThis.fetch = real;
  }
});

test('a vendor pi-ai has no provider for is compared with the gateway\'s routes to it, else counted with nothing to compare', async () => {
  const real = globalThis.fetch;
  const vendors = { hostco: { key: 'HOSTCO_API_KEY', catalog: 'hostco', host: 'api.hostco.test', litellm: 'hostco', list: async () => ['alpha-1', 'beta-2', 'gamma-3'] } };
  try {
    const routes = [
      { model: 'hostco/alpha-1' }, { model: 'openai/beta-2', apiBase: 'https://api.hostco.test/v1' }, { model: 'hostco/retired-0' },
      { model: 'openai/gpt-6.1-sol' }, { model: 'openai/beta-2', apiBase: 'https://other.test/v1' },
    ];
    const viaGateway = await checkVendors({ env: { HOSTCO_API_KEY: 'k' }, catalog: {}, routes, vendors });
    assert.deepEqual(viaGateway.hostco, { against: 'gateway', unlisted: ['gamma-3'], gone: ['retired-0'] });
    const none = await checkVendors({ env: { HOSTCO_API_KEY: 'k' }, catalog: {}, vendors });
    assert.deepEqual(none.hostco, { listed: 3 });
    const text = report({ pinned: '1.8.0', latest: '1.8.0', vendors: { ...viaGateway, other: none.hostco } }).text;
    assert.match(text, /\*\*hostco\*\*: serves `gamma-3`, which the gateway doesn't route\. No longer serves `retired-0`, which the gateway routes\./);
    assert.match(text, /\*\*other\*\*: lists 3 models; nothing to compare \(pi-ai has no provider for it, and no gateway is configured\)\./);
    assert.equal(report({ pinned: '1.8.0', latest: '1.8.0', vendors: { other: none.hostco } }).behind, false);
    const unread = await checkVendors({ env: { HOSTCO_API_KEY: 'k' }, catalog: {}, gatewayFailed: true, vendors });
    assert.match(unread.hostco.failed, /the gateway it is compared with could not be read/);
    const unrouted = await checkVendors({ env: { HOSTCO_API_KEY: 'k' }, catalog: {}, routes: null, vendors });
    assert.deepEqual(unrouted.hostco, { listed: 3, routesUnknown: true });
    assert.match(report({ pinned: '1.8.0', latest: '1.8.0', vendors: unrouted }).text, /nothing to compare \(pi-ai has no provider for it, and the gateway's \/model\/info, which names its routes, could not be read\)/);
  } finally {
    globalThis.fetch = real;
  }
});

test('the gateway\'s /model/info gives each chat model\'s route: its provider prefix and API base', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ data: [
    { model_name: 'muse', model_info: { mode: 'chat' }, litellm_params: { model: 'openai/muse-spark-1.3', api_base: 'https://api.meta.ai/v1' } },
    { model_name: 'fast', litellm_params: { model: 'groq/qwen/qwen3.8-27b' } },
    { model_name: 'emb', model_info: { mode: 'embedding' }, litellm_params: { model: 'openai/text-embedding-3-small' } },
  ] }), { status: 200 });
  try {
    assert.deepEqual(await gatewayModels('https://gw.example', 'k'), { ids: ['muse', 'fast'], routes: [{ model: 'openai/muse-spark-1.3', apiBase: 'https://api.meta.ai/v1' }, { model: 'groq/qwen/qwen3.8-27b', apiBase: undefined }] });
  } finally {
    globalThis.fetch = real;
  }
});

test('OpenRouter is the first check in the issue; the vendors\' keys cross-check it', () => {
  const { text } = report({ pinned: '1.8.0', latest: '1.8.0', openrouter: { added: [], repriced: [] } });
  assert.ok(text.startsWith('## OpenRouter\n'), text.slice(0, 40));
});

test('the workflow maps exactly the model freshness secrets, each to the key the script reads', () => {
  const workflow = parse(readFileSync(new URL('../.github/workflows/model-freshness.yml', import.meta.url), 'utf8'));
  const env = workflow.jobs['model-freshness'].steps.at(-1).env;
  const secrets = Object.values(env).flatMap(v => [...String(v).matchAll(/secrets\.(\w+)/g)].map(m => m[1])).sort();
  assert.deepEqual(secrets, [...FRESHNESS_SECRETS, 'MODEL_FRESHNESS_GATEWAY_KEY', 'MODEL_FRESHNESS_GATEWAY_URL'].sort());
  for (const { key } of Object.values(VENDORS)) assert.match(env[key], new RegExp(`secrets\\.MODEL_FRESHNESS_${key}`), key);
});
