import assert from 'node:assert/strict';
import { test } from 'node:test';
import { catalogPrice, catalogPrices } from '../packages/serve/dist/model.js';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { catalogIds, diffCatalogs, diffVendor, isolatedReadArgs, issuePlan, modelsOf, readCatalog, report, unpricedOnGateway, unreviewedImportRefusal, gatewayIds } from './model-freshness.mjs';

const SCRIPT = fileURLToPath(new URL('./model-freshness.mjs', import.meta.url));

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

test('npm\'s latest pi-ai is imported in this process only in a GitHub Actions job', () => {
  assert.equal(unreviewedImportRefusal({ GITHUB_ACTIONS: 'true' }), undefined);
  for (const env of [{}, { GITHUB_ACTIONS: 'false' }, { CI: 'true' }]) assert.match(unreviewedImportRefusal(env), /runs only in the workflow's latest-catalog job/);
});

test('--catalog-out off GitHub Actions refuses before it installs or imports anything', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mf-out-'));
  try {
    const out = join(dir, 'latest.json');
    const env = { ...process.env, GITHUB_ACTIONS: '' };
    // npm is off the PATH: a refusal that came after an install would fail differently.
    const run = spawnSync(process.execPath, [SCRIPT, '--catalog-out', out, '--against', '0.0.1'], { encoding: 'utf8', env: { ...env, PATH: '' } });
    assert.equal(run.status, 2);
    assert.match(run.stderr, /code nobody here has reviewed/);
    assert.throws(() => readFileSync(out), /ENOENT/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the container that reads the catalog has no network, no home folder of this machine\'s, no capability and a read-only root', () => {
  const args = isolatedReadArgs('/tmp/model-freshness-abc', 'node:24-slim', 'model-freshness-0a1b2c');
  const after = flag => args[args.indexOf(flag) + 1];
  assert.equal(args[0], 'run');
  assert.equal(after('--name'), 'model-freshness-0a1b2c');
  assert.equal(after('--network'), 'none');
  assert.ok(args.includes('--read-only') && args.includes('--rm'));
  assert.equal(after('--cap-drop'), 'ALL');
  assert.equal(after('--security-opt'), 'no-new-privileges');
  assert.equal(after('--user'), '65534:65534');
  assert.equal(after('--env'), 'HOME=/tmp');
  const mounts = args.filter((arg, at) => args[at - 1] === '--mount' || args[at - 1] === '-v' || args[at - 1] === '--volume');
  assert.deepEqual(mounts, ['type=bind,src=/tmp/model-freshness-abc,dst=/catalog,readonly'], 'the install, read-only, is its one mount');
  assert.ok(!args.some(arg => /env-file|--privileged|--network=host/.test(arg)));
});

test('the models a container lists are { provider, id, type } of strings, or refused; a provider named __proto__ is just a name', () => {
  assert.deepEqual(modelsOf([{ provider: 'xai', id: 'grok-4.8', extra: 1 }, { provider: 'openai', id: 'gpt-image-2', type: 'image' }]), [{ provider: 'xai', id: 'grok-4.8' }, { provider: 'openai', id: 'gpt-image-2', type: 'image' }]);
  assert.throws(() => modelsOf({ models: [] }), /listed no models/);
  assert.throws(() => modelsOf([{ provider: 'xai', id: 7 }]), /model 0 is not/);
  assert.throws(() => modelsOf([null]), /model 0 is not/);
  const ids = catalogIds(modelsOf([{ provider: '__proto__', id: 'x' }, { provider: 'xai', id: 'grok-4.8' }]));
  assert.deepEqual(Object.keys(ids).sort(), ['__proto__', 'xai']);
  const read = readCatalog({ latest: '1.0.0', ids });
  assert.deepEqual(Object.keys(read.ids).sort(), ['__proto__', 'xai']);
  assert.equal(Object.getPrototypeOf(read.ids), Object.prototype);
  assert.deepEqual(Object.getOwnPropertyDescriptor(read.ids, '__proto__')?.value, ['x']);
  const diff = diffCatalogs({}, read.ids);
  assert.deepEqual(Object.keys(diff).sort(), ['__proto__', 'xai']);
  assert.deepEqual(Object.getOwnPropertyDescriptor(diff, '__proto__')?.value, { added: ['x'], removed: [] });
});

test('a container whose docker client fails is force-removed by the name it was started under', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mf-rm-'));
  try {
    const log = join(dir, 'docker.log');
    // A docker whose run fails, as a client that died or timed out does, and an npm whose install does nothing.
    writeFileSync(join(dir, 'docker'), `#!/bin/sh\necho "$*" >> '${log}'\ncase "$1" in version) echo 29.0.0;; run) exit 1;; esac\n`);
    chmodSync(join(dir, 'docker'), 0o755);
    writeFileSync(join(dir, 'npm-cli.js'), 'process.exit(0);\n');
    const env = { PATH: `${dir}:${process.env.PATH}`, HOME: process.env.HOME ?? '', npm_execpath: join(dir, 'npm-cli.js') };
    const run = spawnSync(process.execPath, [SCRIPT, '--against', '9.9.9'], { encoding: 'utf8', env });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /the container that reads it failed/);
    const calls = readFileSync(log, 'utf8').trim().split('\n');
    const name = /--name (model-freshness-[0-9a-f]{12})/.exec(calls.find(call => call.startsWith('run ')))?.[1];
    assert.ok(name, calls.join('\n'));
    assert.equal(calls.at(-1), `rm --force ${name}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
