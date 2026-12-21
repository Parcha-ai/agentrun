// The model proxy hands a policy's capCutAnswer the provider's answer to the turn's own request that the run's cap sent
// with less output than it asked (its ticket's capCut), and its client gets what the hook returns. An answer whose request
// the cap did not cut, a side call, and a policy without the hook go as they came. No network: the provider is a fetch.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import * as host from '@parcha/agentrun-kernel/host';

const { startModelProxy } = host;
const KEY = 'session-key-for-tests';
const ANSWER = 'data: {"text":"cut here","finish":"length"}\n\n';

/** What the client reads of one request with `body`, its admission's ticket `ticket`, on a policy whose hook (when
 *  `hooked`) ends the answer in its own words; and the cuts the hook was handed. */
async function answered(t, { ticket, body, hooked = true }) {
  const handed = [];
  const policy = {
    id: 'test',
    routes: [{ method: 'POST', path: '/v1/test' }],
    keyOf: (headers) => String(headers.authorization ?? '').replace(/^Bearer /, ''),
    authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
    apply: (b) => ({ ...b, model: 'session-model' }),
    answers: (b) => b.turn === true,
    outputAsked: (b) => b.max ?? 1_000,
    limitOutput: (b, max) => ({ ...b, max }),
    usageOf: () => ({ input: 10, output: 5 }),
    ...(hooked ? { capCutAnswer: (response, cut, asked) => (handed.push([cut, asked.path]), new Response(response.body.pipeThrough(new TransformStream({ transform: (chunk, c) => c.enqueue(chunk), flush: (c) => c.enqueue(new TextEncoder().encode('data: {"said":"the cap cut it"}\n\n')) })), { status: 200, headers: response.headers })) } : {}),
  };
  const fetch = async () => new Response(ANSWER, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  const p = await startModelProxy({
    policy, model: 'session-model', origin: 'https://provider.invalid', credential: () => 'provider-secret', price: () => 0, log: () => {},
    hooks: { beforeRequest: async () => ticket, afterRequest: async () => {} }, fetch,
  }, KEY);
  t.after(() => p.close());
  const text = await new Promise((resolve, reject) => {
    const { hostname, port } = new URL(p.url);
    const req = request({ host: hostname, port, method: 'POST', path: '/v1/test', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` } }, (res) => {
      let out = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { out += chunk; });
      res.on('end', () => resolve(out));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
  return { text, handed };
}

const CUT = { capUsd: 1, raiseToUsd: 1.5 };

test("the turn's own answer to a request the run's cap limited reaches its client as the policy's capCutAnswer makes it; any other goes as it came", async (t) => {
  const cut = await answered(t, { ticket: { outputTokensMax: 100, capCut: CUT }, body: { turn: true, max: 1_000 } });
  assert.equal(cut.text, `${ANSWER}data: {"said":"the cap cut it"}\n\n`, 'ended in the policy\'s words');
  assert.deepEqual(cut.handed, [[CUT, '/v1/test']], 'handed the cut and the path its client called');
  const uncut = await answered(t, { ticket: { outputTokensMax: 100 }, body: { turn: true, max: 1_000 } });
  assert.deepEqual([uncut.text, uncut.handed], [ANSWER, []], 'a request the cap did not cut');
  const side = await answered(t, { ticket: { outputTokensMax: 100, capCut: CUT }, body: { turn: false, max: 1_000 } });
  assert.deepEqual([side.text, side.handed], [ANSWER, []], 'a side call');
  const unhooked = await answered(t, { ticket: { outputTokensMax: 100, capCut: CUT }, body: { turn: true, max: 1_000 }, hooked: false });
  assert.equal(unhooked.text, ANSWER, 'a policy without the hook');
});

test("a stale cut refuses before dispatch with a one-second retry", async t => {
  let sent = 0;
  const p = await startModelProxy({
    policy: {
      id: "test", routes: [{ method: "POST", path: "/v1/test" }],
      keyOf: headers => headers.authorization, authHeaders: () => ({}),
      apply: body => body, answers: () => true, outputAsked: () => 10,
      limitOutput: body => body, usageOf: () => ({}),
    },
    model: "test", origin: "https://provider.invalid", credential: () => "example", price: () => 0, log: () => {},
    hooks: { async beforeRequest() { throw Object.assign(new Error("unavailable"), { name: "UsageCutUnavailable" }); }, afterRequest: async () => {} },
    fetch: async () => { sent++; return new Response(ANSWER); },
  }, KEY);
  t.after(() => p.close());
  const response = await fetch(new URL("/v1/test", p.url), {
    method: "POST", headers: { authorization: KEY, "content-type": "application/json" }, body: "{}",
  });
  await response.text();
  assert.deepEqual([response.status, response.headers.get("retry-after"), sent], [503, "1", 0]);
});
