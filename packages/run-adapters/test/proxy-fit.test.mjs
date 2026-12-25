// A Responses body over the proxy's 32 MiB bound is fitted, not refused, when its policy can fit it (fit.ts): a long run
// on Codex resends its whole conversation, and its earlier reasoning items' encrypted content and its images' base64
// grow it past the bound without counting toward the context its compaction watches. A production run failed after
// 199 requests with "413 Payload Too Large: the body is too large". No network: the provider is a scripted fetch.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { FILE_LEFT_OUT, FIT_BLOCK, fitResponsesBody, fitResponsesResults, IMAGE_LEFT_OUT, startModelProxy } from '@parcha/agentrun-kernel/host';

const MIB = 1024 * 1024;
const bytes = (body) => Buffer.byteLength(JSON.stringify(body), 'utf8');
const user = (text) => ({ role: 'user', content: [{ type: 'input_text', text }] });
const reasoning = (i, size) => ({ type: 'reasoning', id: `rs_${i}`, summary: [], encrypted_content: 'e'.repeat(size) });
const call = (i) => ({ type: 'function_call', id: `fc_${i}`, call_id: `call_${i}`, name: 'read', arguments: `{"path":"notes-${i}.md"}` });
const output = (i, text = `notes ${i}`) => ({ type: 'function_call_output', call_id: `call_${i}`, output: text });
const image = (size) => ({ type: 'input_image', image_url: `data:image/png;base64,${'i'.repeat(size)}` });

/** A conversation of `turns` steps after one user message, each a reasoning item of `size` bytes, a call and its output. */
function conversation(turns, size) {
  const input = [user('Research the question.')];
  for (let i = 0; i < turns; i++) input.push(reasoning(i, size), call(i), output(i));
  return { model: 'gpt-test', store: false, include: ['reasoning.encrypted_content'], input };
}

test('a body within the bound is sent as it is, with no report', () => {
  const body = conversation(10, 1_000);
  const fitted = fitResponsesBody(body, 32 * MIB);
  assert.equal(fitted.body, body);
  assert.equal(fitted.report, undefined);
});

test('a body over the bound drops the reasoning of its oldest items only, in whole blocks, and keeps every call, output and message', () => {
  const body = conversation(200, 200_000); // about 38 MiB, most of it reasoning
  assert.ok(bytes(body) > 32 * MIB);
  const { body: fitted, report } = fitResponsesBody(body, 32 * MIB);
  assert.ok(bytes(fitted) <= 32 * MIB, `${bytes(fitted)}`);
  assert.equal(report.items % FIT_BLOCK, 0, JSON.stringify(report));
  assert.ok(report.items <= body.input.length - Math.ceil(body.input.length / 8), 'never into the newest eighth');
  const end = report.items;
  // Nothing but reasoning left the input, and only from its first `end` items.
  const kept = body.input.filter((item, i) => !(i < end && item.type === 'reasoning'));
  assert.deepEqual(fitted.input, kept);
  assert.equal(report.reasoning, body.input.slice(0, end).filter((item) => item.type === 'reasoning').length);
  assert.deepEqual(fitted.input.filter((item) => item.type === 'function_call'), body.input.filter((item) => item.type === 'function_call'), 'every call keeps its id');
  assert.deepEqual({ ...fitted, input: undefined }, { ...body, input: undefined }, 'no other field changes');
  assert.equal(report.before, bytes(body));
  assert.equal(report.after, bytes(fitted));
});

test('the part left out ends at the same item as the conversation grows, until it no longer fits: successive requests share their prefix', () => {
  const body = conversation(200, 200_000);
  const first = fitResponsesBody(body, 32 * MIB);
  let grown = body;
  let same = 0;
  for (let i = 0; i < 12; i++) {
    grown = { ...grown, input: [...grown.input, reasoning(900 + i, 60_000), call(900 + i), output(900 + i)] };
    const next = fitResponsesBody(grown, 32 * MIB);
    if (next.report.items !== first.report.items) {
      assert.equal(next.report.items, first.report.items + FIT_BLOCK, 'it grows by one block');
      break;
    }
    same++;
    assert.deepEqual(next.body.input.slice(0, first.body.input.length), first.body.input, `request ${i + 2} begins with the first one`);
  }
  assert.ok(same >= 3, `the boundary held for ${same} requests`);
});

test('images and files in the oldest part keep their place as a line saying they were left out; the newest eighth keeps its own', () => {
  const input = [user('Look at these.')];
  for (let i = 0; i < 40; i++) {
    input.push(call(i), { ...output(i), output: [{ type: 'input_text', text: `page ${i}` }, image(1 * MIB)] });
  }
  input.push({ role: 'user', content: [{ type: 'input_text', text: 'and this file' }, { type: 'input_file', filename: 'a.pdf', file_data: 'f'.repeat(2 * MIB) }] });
  const body = { model: 'gpt-test', input };
  const { body: fitted, report } = fitResponsesBody(body, 32 * MIB);
  assert.ok(bytes(fitted) <= 32 * MIB);
  assert.ok(report.images > 0, JSON.stringify(report));
  const end = report.items;
  assert.equal(fitted.input.length, input.length, 'no item dropped: only reasoning is ever dropped');
  for (const [i, item] of fitted.input.entries()) {
    const parts = Array.isArray(item.output) ? item.output : [];
    if (i < end) assert.ok(!parts.some((part) => part.type === 'input_image'), `item ${i} is in the part left out`);
    else assert.deepEqual(item, input[i], `item ${i} is newer than the part left out`);
  }
  const leftOut = fitted.input.flatMap((item) => (Array.isArray(item.output) ? item.output : [])).filter((part) => part.text === IMAGE_LEFT_OUT);
  assert.equal(leftOut.length, report.images);
  // The file is the newest item: never left out.
  assert.equal(fitted.input.at(-1).content[1].type, 'input_file');
  // A file in the oldest part is a line too.
  const old = { model: 'gpt-test', input: [{ role: 'user', content: [{ type: 'input_file', filename: 'a.pdf', file_data: 'f'.repeat(30 * MIB) }] }, ...Array.from({ length: 15 }, (_, i) => output(i, 'x'.repeat(200_000)))] };
  const filed = fitResponsesBody(old, 32 * MIB);
  assert.deepEqual(filed.body.input[0].content, [{ type: 'input_text', text: FILE_LEFT_OUT }]);
  assert.equal(filed.report.files, 1);
});

test('a body that cannot fit with all but its newest eighth left out, or whose bulk is words, is not fitted', () => {
  // Words: a tool's long output is something the model read, so it is never left out.
  const words = { model: 'gpt-test', input: [user('go'), ...Array.from({ length: 40 }, (_, i) => output(i, 'w'.repeat(1 * MIB)))] };
  assert.equal(fitResponsesBody(words, 32 * MIB), undefined);
  // The newest eighth alone is over the bound.
  const newest = conversation(16, 100);
  newest.input.push(output(99, 'n'.repeat(33 * MIB)));
  assert.equal(fitResponsesBody(newest, 32 * MIB), undefined);
  assert.equal(fitResponsesBody({ model: 'gpt-test', input: 'x'.repeat(33 * MIB) }, 32 * MIB), undefined, 'an input that is not a list');
});

test('fitting reads each item once: seven million items over the bound are answered in seconds, not refitted per block', () => {
  // Every block boundary used to rebuild and measure the whole prefix again: quadratic in the items, so a body of tiny
  // items could hold the host's event loop for hours.
  const body = { model: 'gpt-test', input: new Array(7_000_000).fill(null) };
  assert.ok(bytes(body) > 32 * MIB);
  const started = performance.now();
  assert.equal(fitResponsesBody(body, 32 * MIB), undefined, 'nothing to leave out');
  const ms = performance.now() - started;
  assert.ok(ms < 10_000, `${Math.round(ms)} ms`);
  // The same many items with reasoning to drop among them: fitted, in one pass.
  const mixed = { model: 'gpt-test', input: Array.from({ length: 400_000 }, (_, i) => (i % 4 === 0 ? reasoning(i, 400) : null)) };
  const start2 = performance.now();
  const fitted = fitResponsesBody(mixed, 32 * MIB);
  assert.ok(fitted.report && fitted.report.reasoning > 0 && bytes(fitted.body) <= 32 * MIB);
  assert.ok(performance.now() - start2 < 10_000);
});

// Through the proxy -------------------------------------------------------------------------------------------------

const KEY = 'session-key-for-tests';
const policyOf = (fit) => ({
  id: 'test',
  routes: [{ method: 'POST', path: '/v1/responses' }],
  keyOf: (headers) => String(headers.authorization ?? '').replace(/^Bearer /, ''),
  authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
  apply: (body) => body,
  usageOf: () => ({ input: 7, output: 2, cacheRead: 0 }),
  ...(fit ? { fit: fitResponsesBody } : {}),
});

/** One request of `body` through a proxy whose policy fits (or not): its status, its answer, what the provider was sent
 *  and the proxy's log lines. */
async function through(t, body, fit = true) {
  const sentUp = [];
  const logged = [];
  const fetch = async (_url, init) => {
    sentUp.push(JSON.parse(init.body));
    return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const hooks = { beforeRequest: async () => ({}), afterRequest: async () => {} };
  const p = await startModelProxy({ policy: policyOf(fit), model: 'gpt-test', origin: 'https://provider.invalid', credential: () => 'provider-secret', hooks, price: () => 0.001, log: (line) => logged.push(String(line)), fetch }, KEY);
  t.after(() => p.close());
  const { hostname, port } = new URL(p.url);
  const answer = await new Promise((resolve, reject) => {
    const req = request({ host: hostname, port, method: 'POST', path: '/v1/responses', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` } }, (res) => {
      let text = '';
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
  return { ...answer, sentUp, logged };
}

test('through the proxy: a 38 MiB conversation is fitted and sent, and the log says what was left out with none of it', async (t) => {
  const body = conversation(200, 200_000);
  const { status, sentUp, logged } = await through(t, body);
  assert.equal(status, 200);
  assert.equal(sentUp.length, 1);
  assert.ok(bytes(sentUp[0]) <= 32 * MIB, `${bytes(sentUp[0])}`);
  assert.ok(sentUp[0].input.length < body.input.length);
  const line = logged.find((one) => one.includes('fitted'));
  assert.ok(line, logged.join('\n'));
  assert.ok(!line.includes('eeee'), 'no part of an item in the log');
});

test('through the proxy: a policy with no fit refuses a body over the bound 413 as before, and one that cannot fit is refused in words', async (t) => {
  const big = conversation(200, 200_000);
  const plain = await through(t, big, false);
  assert.equal(plain.status, 413);
  assert.equal(plain.sentUp.length, 0);
  const words = { model: 'gpt-test', input: [user('go'), ...Array.from({ length: 40 }, (_, i) => output(i, 'w'.repeat(1 * MIB)))] };
  const refused = await through(t, words);
  assert.equal(refused.status, 413);
  assert.match(refused.text, /even with its older reasoning, images and files left out/);
  assert.equal(refused.sentUp.length, 0);
});

test('the results since the last answer are held to a length together: the longest cut to one length, the shorter and every earlier item as they were', () => {
  const printed = (i, text) => ({ type: 'custom_tool_call_output', call_id: `call_${i}`, output: [{ type: 'input_text', text: 'Script completed' }, { type: 'input_text', text }, image(10_000)] });
  const input = [user('Go'), call(1), output(1, 'o'.repeat(50_000)), reasoning(2, 10), call(2), call(3), call(4), output(2, 'a'.repeat(30_000)), printed(3, 'b'.repeat(20_000)), output(4, 'c'.repeat(1_000)), user('Summarise.')];
  const body = { model: 'gpt-test', input };
  assert.equal(fitResponsesResults(body, 60_000), body, 'within it: as it is');
  const fitted = fitResponsesResults(body, 21_016);
  assert.deepEqual(fitted.input.filter((_, i) => i !== 7 && i !== 8), input.filter((_, i) => i !== 7 && i !== 8));
  const [long, script] = [fitted.input[7].output, fitted.input[8].output];
  assert.match(long, /^a+\n\[kept \d+ of 30000 characters/);
  assert.match(script[1].text, /^b+\n\[kept \d+ of 20000 characters/);
  assert.deepEqual([script[0], script[2]], [input[8].output[0], input[8].output[2]]);
  const sum = long.length + script[0].text.length + script[1].text.length + 1_000;
  assert.ok(sum <= 21_016 && sum > 20_900, `${sum}`);
  assert.match(fitResponsesResults(body, 0).input[7].output, /^\[not shown: this result is 30000 characters/);
  assert.deepEqual(fitResponsesResults({ input: 'text' }, 0), { input: 'text' });
  assert.equal(input[7].output.length, 30_000, 'the body given is not changed');
});
