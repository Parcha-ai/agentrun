// docs/cloud.md's generated block: read from a cloud's public answers, rendered with the command table, held by --check.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CLOUD_END, CLOUD_START, readSnapshot, renderBlock, snapshotProblems, withBlock } from './generate-cloud-page.mjs';

const command = (noun, verb, operationId, method, path) => ({ command: verb ? [noun, verb] : [noun], operationId, method, path });
const COMMANDS = [
  command('runs', 'get', 'getRun', 'GET', '/runs/{run_id}'),
  command('runs', 'cancel', 'cancelRun', 'POST', '/runs/{run_id}/cancel'),
  command('stats', undefined, 'getStats', 'GET', '/stats'),
  command('local', 'get-observations', 'getObservations', 'GET', '/observations'),
];
const snapshot = (own) => ({
  read_from: 'https://cloud.example/v2',
  read_on: '2026-12-11',
  served: ['cancelRun', 'getRun'],
  own_server: own,
  harnesses: [{ id: 'pi', label: 'Pi', default_model: 'agent-model/m' }],
  tools: [{ name: 'web_search', blurb: 'Search the web' }, { name: 'llm', blurb: 'Ask the model once', call_only: true }, { name: 'codemode', blurb: 'Run a script', meta: true }],
  limits: { max_body_bytes: 1048576, input_wait_s: 3600, max_cost_usd: null },
  catalog_sources: ['builtin', 'fal'],
});

test('every command lands in one list: on Cloud, only on a server of your own, or not on Cloud yet', () => {
  const block = renderBlock(snapshot(['GET /observations']), COMMANDS);
  assert.ok(block.startsWith(CLOUD_START) && block.endsWith(CLOUD_END));
  assert.match(block, /Cloud serves 2 of the CLI's 4 API commands/);
  assert.match(block, /#### On Cloud\n\n- `runs`: cancel, get\n/);
  assert.match(block, /#### Only on a server of your own\n\n[^#]*- `local`: get-observations\n/);
  assert.match(block, /#### Not on Cloud yet\n\n[^#]*- `stats`\n/);
  assert.match(block, /\| `max_body_bytes` \| 1 MiB \|/);
  assert.match(block, /\| `input_wait_s` \| 1 h \|/);
  assert.doesNotMatch(block, /max_cost_usd/, 'a spend range is money, and a null limit says nothing');
  assert.match(block, /\| `fal` \| fal's image, video and audio models/);
  // A tool says how it is used: granted by name, a workflow call node's alone, or no grant at all.
  assert.match(block, /\| `web_search` \| Search the web \| granted by name in an agent's `tools` \|/);
  assert.match(block, /\| `llm` \| Ask the model once \| only in a workflow's `call` node \|/);
  assert.match(block, /\| `codemode` \| Run a script \| not granted: allowed or denied in Settings → Tools \|/);
});

test('a document with no own_server list puts every command left out under one heading', () => {
  const block = renderBlock(snapshot(null), COMMANDS);
  assert.match(block, /#### Not on Cloud\n\n[^#]*- `local`: get-observations\n- `stats`\n/);
  assert.doesNotMatch(block, /Only on a server of your own|Not on Cloud yet/);
});

test('a command added to the table changes the block, so --check fails until the page is regenerated', () => {
  const before = renderBlock(snapshot(null), COMMANDS);
  const after = renderBlock(snapshot(null), [...COMMANDS, command('runs', 'pause', 'pauseRun', 'POST', '/runs/{run_id}/pause')]);
  assert.notEqual(after, before);
  assert.match(after, /- `runs`: pause\n/);
});

test('a limit or catalog source with no words is a problem, a money limit is not shown and not one', () => {
  assert.deepEqual(snapshotProblems(snapshot(null)), []);
  const odd = { ...snapshot(null), limits: { brand_new_limit: 1, max_cost_usd: { min: 1, max: 2 } }, catalog_sources: ['builtin', 'newsource'] };
  assert.deepEqual(snapshotProblems(odd).map((problem) => problem.split(',')[0]), ['docs/cloud/served.json names the limit brand_new_limit', 'docs/cloud/served.json names the catalog source newsource']);
});

test('the block is replaced between its markers alone, and a page with none or two is refused', () => {
  const page = `# Title\n\nbefore\n${CLOUD_START}\nold\n${CLOUD_END}\nafter\n`;
  assert.equal(withBlock(page, `${CLOUD_START}\nnew\n${CLOUD_END}`), `# Title\n\nbefore\n${CLOUD_START}\nnew\n${CLOUD_END}\nafter\n`);
  assert.throws(() => withBlock('# no block\n', 'x'), /holds no single/);
  assert.throws(() => withBlock(`${page}${CLOUD_START}\n${CLOUD_END}\n`, 'x'), /holds no single/);
});

test('a snapshot keeps what the cloud serves and says of itself, nothing it marks unsupported or unavailable', async () => {
  const answers = {
    '/openapi.json': {
      info: { 'x-agentrun-serve': { own_server: ['GET /observations'] } },
      paths: {
        '/runs/{run_id}': { get: { operationId: 'getRun' }, parameters: [] },
        '/stats': { get: { operationId: 'getStats', 'x-agentrun-serve-unsupported': { capability: 'stats', reason: 'off' } } },
        '/tools/catalog': { get: { operationId: 'listToolCatalog', parameters: [{ name: 'source', schema: { pattern: '^(builtin|fal)(,(builtin|fal))*$' } }] } },
      },
    },
    '/capabilities': {
      harnesses: [{ id: 'pi', label: 'Pi', available: true, default_model: 'agent-model/m' }, { id: 'opencode', label: 'OpenCode', available: false }],
      tools: [{ name: 'web_search', blurb: 'Search the web', available: true }, { name: 'email_send', blurb: 'Send', available: false }, { name: 'llm', blurb: 'Ask', available: true, call_only: true }, { name: 'codemode', blurb: 'Script', available: true, meta: true }],
      limits: { max_body_bytes: 1048576 },
    },
  };
  const asked = [];
  const fetchImpl = async (url, init) => {
    asked.push([url, init.headers.authorization]);
    const body = answers[new URL(url).pathname.replace(/^\/v2/, '')];
    return { ok: Boolean(body), status: body ? 200 : 404, json: async () => body };
  };
  const read = await readSnapshot('https://cloud.example/v2', fetchImpl);
  assert.deepEqual(asked, [['https://cloud.example/v2/openapi.json', undefined], ['https://cloud.example/v2/capabilities', undefined]], 'public reads, no token');
  assert.deepEqual(read.served, ['getRun', 'listToolCatalog']);
  assert.deepEqual(read.own_server, ['GET /observations']);
  assert.deepEqual(read.harnesses, [{ id: 'pi', label: 'Pi', default_model: 'agent-model/m' }]);
  assert.deepEqual(read.tools, [{ name: 'web_search', blurb: 'Search the web' }, { name: 'llm', blurb: 'Ask', call_only: true }, { name: 'codemode', blurb: 'Script', meta: true }]);
  assert.deepEqual(read.catalog_sources, ['builtin', 'fal']);
  assert.match(read.read_on, /^\d{4}-\d{2}-\d{2}$/);
});
