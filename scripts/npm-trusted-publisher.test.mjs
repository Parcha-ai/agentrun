// The trusted-publisher check the publish step runs before any upload (scripts/npm-trusted-publisher.mjs), against a fake fetch
// that answers as GitHub's OIDC token endpoint and npm's exchange do.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkTrustedPublisher, escapedName, main } from './npm-trusted-publisher.mjs';

const NAME = '@parcha/agentrun-workflow-ui';
const ENV = { ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.example/request?api-version=2.0', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-token' };
const ID_TOKEN = 'the-job-id-token';
const PUBLISH_TOKEN = 'npm-publish-token-never-printed';
const json = (status, body, headers = {}) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

// `exchange` is the list of answers npm's exchange gives, one per request (the last repeats); `issue` GitHub's, likewise.
function fake({ issue = [json(200, { value: ID_TOKEN })], exchange = [json(201, { token: PUBLISH_TOKEN })] } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? 'GET', authorization: init.headers?.authorization });
    const answers = url.startsWith('https://token.actions.example/') ? issue : exchange;
    const answer = answers[Math.min(calls.filter(call => call.url === url).length - 1, answers.length - 1)];
    if (answer instanceof Error) throw answer;
    return answer.clone();
  };
  return { calls, fetchImpl };
}
const options = fetchImpl => ({ env: ENV, fetchImpl, wait: async () => {}, timeoutMs: 1_000 });

test('a scoped name keeps its @ and escapes its slash, as npm asks the exchange', () => {
  assert.equal(escapedName(NAME), '@parcha%2fagentrun-workflow-ui');
  assert.equal(escapedName('unscoped'), 'unscoped');
});

test('npm accepting the job\'s OIDC token passes, and neither token is printed', async () => {
  const { calls, fetchImpl } = fake();
  const result = await checkTrustedPublisher(NAME, options(fetchImpl));
  assert.deepEqual(result, { code: 0, line: `npm's trusted publisher for ${NAME} accepts this workflow.` });
  assert.deepEqual(calls.map(({ url, method, authorization }) => [url, method, authorization]), [
    ['https://token.actions.example/request?api-version=2.0&audience=npm%3Aregistry.npmjs.org', 'GET', 'Bearer request-token'],
    ['https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/@parcha%2fagentrun-workflow-ui', 'POST', `Bearer ${ID_TOKEN}`],
  ]);
  assert.ok(!result.line.includes(ID_TOKEN) && !result.line.includes(PUBLISH_TOKEN));
});

// beta.589 to beta.600: npm had the package (its bootstrap version) but no publisher for this workflow, so `npm publish` fell back
// to no credentials (ENEEDAUTH) after the other packages had gone out.
test('npm refusing the exchange (a package with no trusted publisher for this workflow) exits 1, naming npm\'s message and the setting', async () => {
  const { fetchImpl } = fake({ exchange: [json(404, { message: 'No matching trusted publisher found' })] });
  const { code, line } = await checkTrustedPublisher(NAME, options(fetchImpl));
  assert.equal(code, 1);
  assert.match(line, /npm refused this workflow's OIDC token for @parcha\/agentrun-workflow-ui \(HTTP 404: No matching trusted publisher found\)/);
  assert.match(line, /missing or names another workflow, or npm rejected the token, so its publish would fail with ENEEDAUTH/);
  assert.match(line, /repository Parcha-ai\/agentrun, workflow release\.yml, environment npm-release/);
  for (const status of [400, 401, 403]) assert.equal((await checkTrustedPublisher(NAME, options(fake({ exchange: [json(status, 'refused')] }).fetchImpl))).code, 1, `HTTP ${status}`);
});

test('a refusal is authoritative and asked once; a 5xx or no answer is asked again, and passes when npm then accepts', async () => {
  const refused = fake({ exchange: [json(403, { message: 'no' })] });
  await checkTrustedPublisher(NAME, options(refused.fetchImpl));
  assert.equal(refused.calls.filter(call => call.method === 'POST').length, 1);
  const flaky = fake({ exchange: [json(503, 'busy'), new TypeError('fetch failed'), json(200, { token: PUBLISH_TOKEN })] });
  assert.equal((await checkTrustedPublisher(NAME, options(flaky.fetchImpl))).code, 0);
  assert.equal(flaky.calls.filter(call => call.method === 'POST').length, 3);
});

test('a check that could not ask exits 2, never 0: no OIDC token in the job, GitHub issuing none, npm unreachable or tokenless', async () => {
  const noToken = await checkTrustedPublisher(NAME, { ...options(fake().fetchImpl), env: {} });
  assert.equal(noToken.code, 2);
  assert.match(noToken.line, /no OIDC token \(it needs id-token: write/);
  const github = await checkTrustedPublisher(NAME, options(fake({ issue: [json(500, 'down')] }).fetchImpl));
  assert.deepEqual([github.code, /GitHub issued no OIDC token \(HTTP 500: down\)/.test(github.line)], [2, true]);
  const empty = await checkTrustedPublisher(NAME, options(fake({ issue: [json(200, {})] }).fetchImpl));
  assert.deepEqual([empty.code, /its answer had no token/.test(empty.line)], [2, true]);
  const down = await checkTrustedPublisher(NAME, options(fake({ exchange: [new TypeError('fetch failed')] }).fetchImpl));
  assert.deepEqual([down.code, /no answer: fetch failed/.test(down.line)], [2, true]);
  const tokenless = await checkTrustedPublisher(NAME, options(fake({ exchange: [json(200, {})] }).fetchImpl));
  assert.deepEqual([tokenless.code, /HTTP 200 with no token/.test(tokenless.line)], [2, true]);
});

test('the command reads the package name from its manifest, and exits 2 on bad arguments or an unreadable manifest', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentrun-trusted-publisher-'));
  try {
    await mkdir(join(root, 'packages', 'workflow-ui'), { recursive: true });
    await writeFile(join(root, 'packages', 'workflow-ui', 'package.json'), JSON.stringify({ name: NAME }));
    const { calls, fetchImpl } = fake();
    assert.equal((await main(['node', 'script', '--package', 'workflow-ui'], { root, ...options(fetchImpl) })).code, 0);
    assert.ok(calls.at(-1).url.endsWith('/@parcha%2fagentrun-workflow-ui'));
    assert.equal((await main(['node', 'script', '--package'], { root, ...options(fetchImpl) })).code, 2);
    assert.equal((await main(['node', 'script', '--package', 'workflow-ui', 'extra'], { root, ...options(fetchImpl) })).code, 2);
    const missing = await main(['node', 'script', '--package', 'absent'], { root, ...options(fetchImpl) });
    assert.equal(missing.code, 2);
    assert.match(missing.line, /^absent: npm's trusted publisher could not be checked/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a throttled or timed-out exchange (429, 408) is asked again, honouring Retry-After, and is never taken for a missing publisher', async () => {
  const waits = [];
  const later = fake({ exchange: [json(429, 'slow down', { 'retry-after': '7' }), json(408, 'timeout'), json(201, { token: PUBLISH_TOKEN })] });
  assert.equal((await checkTrustedPublisher(NAME, { ...options(later.fetchImpl), wait: async ms => { waits.push(ms); } })).code, 0);
  assert.deepEqual(waits, [7_000, 4_000]);
  const always = await checkTrustedPublisher(NAME, options(fake({ exchange: [json(429, 'slow down')] }).fetchImpl));
  assert.equal(always.code, 2);
  assert.match(always.line, /could not be checked: the exchange gave HTTP 429: slow down/);
});

test('an error body that echoes a token never reaches the line: the job\'s tokens and anything shaped like a JWT are masked', async () => {
  const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJyZXBvIn0.c2lnbmF0dXJl';
  const refused = await checkTrustedPublisher(NAME, options(fake({ exchange: [json(401, { message: `bad bearer ${ID_TOKEN} or ${jwt}` })] }).fetchImpl));
  assert.equal(refused.code, 1);
  assert.ok(!refused.line.includes(ID_TOKEN) && !refused.line.includes(jwt), refused.line);
  assert.match(refused.line, /bad bearer \*\*\* or \*\*\*/);
  const github = await checkTrustedPublisher(NAME, options(fake({ issue: [json(500, 'request-token rejected')] }).fetchImpl));
  assert.ok(!github.line.includes('request-token'), github.line);
});

test('a malformed OIDC request URL exits 2, never 1', async () => {
  const result = await checkTrustedPublisher(NAME, { ...options(fake().fetchImpl), env: { ...ENV, ACTIONS_ID_TOKEN_REQUEST_URL: 'not a url' } });
  assert.equal(result.code, 2);
  assert.match(result.line, /request URL is not a URL/);
});
