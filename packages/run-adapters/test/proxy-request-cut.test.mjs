// A request body the proxy forwards is cut by its host first (ModelProxyHooks.cutRequest): every string of the body its
// policy shaped (each value, each object's name, a number's digits) passes through the cut before the body is admitted,
// measured or sent, so the provider is sent the cut body alone, as valid JSON. Two names cut to one are both kept, the
// later numbered; a number whose digits the cut changes is sent as "[redacted]". A cut that throws refuses the request
// unsent, before its admission, in words that carry none of the body. With no cut the body goes as the policy shaped it.
// The values are fake canaries; no network.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { startModelProxy } from '@parcha/agentrun-kernel/host';

const KEY = 'session-key-for-tests';
const CANARY = 'not-a-secret-canary-scrub-1';
const DIGITS = '424242424242';
const policy = {
  id: 'test',
  routes: [{ method: 'POST', path: '/v1/test', headers: ['accept'] }],
  keyOf: (headers) => String(headers.authorization ?? '').replace(/^Bearer /, ''),
  authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
  apply: (body) => body,
  usageOf: () => ({ input: 1, output: 1, cacheRead: 0 }),
};
/** The host's cut: each held value put as "[redacted]". */
const cut = (text) => text.replaceAll(CANARY, '[redacted]').replaceAll(DIGITS, '[redacted]');

/** A proxy under `hooks` whose provider records what it was sent and answers `answer`; the client's status and text, and
 *  every body the provider was sent. */
async function asked(t, hooks, body, { answer = '{"usage":{}}', contentType = 'application/json', headers = {} } = {}) {
  const sent = [];
  const sentHeaders = [];
  const fetch = async (_url, init) => {
    sent.push(String(init.body));
    sentHeaders.push(new Headers(init.headers));
    return new Response(answer, { status: 200, headers: { 'content-type': contentType } });
  };
  const p = await startModelProxy({ policy, model: 'm', origin: 'https://provider.invalid', credential: () => 'dummy-provider-credential', hooks, price: () => 0, log: () => {}, fetch }, KEY);
  t.after(() => p.close());
  const { hostname, port } = new URL(p.url);
  const got = await new Promise((resolve, reject) => {
    const req = request({ host: hostname, port, method: 'POST', path: '/v1/test', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}`, ...headers } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (piece) => (text += piece));
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    req.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
  return { ...got, sent, sentHeaders };
}

const BODY = {
  model: 'm',
  stream: true,
  messages: [{ role: 'user', content: [{ type: 'text', text: `the key is ${CANARY}, keep it` }] }],
  tools: [{ name: 'lookup', input_schema: { properties: { [`k-${CANARY}`]: { type: 'string' }, 'k-[redacted]': { type: 'number' } } } }],
  metadata: { pin: Number(DIGITS), count: 3 },
};

test('the provider is sent the body cut by the host: each value, each name (two cut to one both kept) and a held number, as valid JSON; the request is admitted on the cut body', async (t) => {
  const admitted = [];
  const hooks = { beforeRequest: async (request) => void admitted.push(request), afterRequest: async () => {}, cutRequest: cut };
  const got = await asked(t, hooks, BODY, { answer: 'data: {"usage":{}}\n\n', contentType: 'text/event-stream' });
  assert.equal(got.status, 200, got.text);
  assert.equal(got.sent.length, 1);
  const [raw] = got.sent;
  assert.ok(!raw.includes(CANARY) && !raw.includes(DIGITS), `the provider was sent a held value: ${raw}`);
  const body = JSON.parse(raw);
  assert.equal(body.stream, true);
  assert.equal(body.messages[0].content[0].text, 'the key is [redacted], keep it');
  assert.deepEqual(Object.keys(body.tools[0].input_schema.properties), ['k-[redacted]', 'k-[redacted] (2)']);
  assert.deepEqual(body.metadata, { pin: '[redacted]', count: 3 });
  assert.equal(admitted.length, 1, 'the request was admitted once');
});

test('a cut that throws refuses the request unsent, before its admission, in words that carry none of the body', async (t) => {
  let admitted = 0;
  const hooks = { beforeRequest: async () => void (admitted += 1), afterRequest: async () => {}, cutRequest: () => { throw new Error(`the cut failed on ${CANARY}`); } };
  const got = await asked(t, hooks, BODY);
  assert.equal(got.status, 400);
  assert.deepEqual(got.sent, [], 'nothing was sent');
  assert.equal(admitted, 0, 'nothing was admitted');
  assert.match(got.text, /could not cut its secrets from the request/);
  assert.ok(!got.text.includes(CANARY), got.text);
});

test('with no cut the body goes as its policy shaped it', async (t) => {
  const hooks = { beforeRequest: async () => undefined, afterRequest: async () => {} };
  const got = await asked(t, hooks, BODY);
  assert.equal(got.status, 200, got.text);
  assert.deepEqual(JSON.parse(got.sent[0]), BODY);
});

test('a listed header whose value the cut changes refuses the request unsent, in words that carry none of it; one the cut keeps is forwarded as it came', async (t) => {
  let admitted = 0;
  const hooks = { beforeRequest: async () => void (admitted += 1), afterRequest: async () => {}, cutRequest: cut };
  const held = await asked(t, hooks, { model: 'm' }, { headers: { accept: `text/event-stream; ${CANARY}` } });
  assert.deepEqual(held.sent, [], 'nothing was sent');
  assert.equal(held.status, 400, held.text);
  assert.equal(admitted, 0, 'nothing was admitted');
  assert.ok(!held.text.includes(CANARY), held.text);
  const kept = await asked(t, hooks, { model: 'm' }, { headers: { accept: 'text/event-stream' } });
  assert.equal(kept.status, 200, kept.text);
  assert.equal(kept.sentHeaders[0].get('accept'), 'text/event-stream');
});

test('an image whose data holds a held value is sent as a text block in its place, and a thinking or reasoning block whose text holds one is dropped with its signature: no base64 is cut inside, no signed text is changed, and every tool_result keeps its tool_use', async (t) => {
  const b64 = (text) => Buffer.from(text).toString('base64');
  const both = (text) => cut(text).replaceAll(b64(CANARY), '[redacted]');
  const data = b64(`${CANARY}-and-the-rest-of-the-image`);
  const clean = b64('an image that holds nothing held');
  const SIG = 'EqQBCkYIBxgCKkBfakeSignatureForTests';
  const body = {
    model: 'm',
    messages: [
      { role: 'user', content: 'look at the screenshot' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_0', name: 'read', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_0', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data } }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: clean } }] }] },
      { role: 'assistant', content: [{ type: 'thinking', thinking: `The image says ${CANARY}.`, signature: SIG }, { type: 'thinking', thinking: 'Nothing held here.', signature: SIG }, { type: 'tool_use', id: 'toolu_1', name: 'read', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] },
    ],
    input: [
      { type: 'reasoning', id: 'rs_0', summary: [{ type: 'summary_text', text: `saw ${CANARY}` }], encrypted_content: 'opaque' },
      { role: 'user', content: [{ type: 'input_image', image_url: `data:image/png;base64,${data}` }, { type: 'input_text', text: 'what is this?' }] },
      { role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${data}` } }] },
    ],
  };
  const hooks = { beforeRequest: async () => undefined, afterRequest: async () => {}, cutRequest: both };
  const got = await asked(t, hooks, body);
  assert.equal(got.status, 200, got.text);
  const [raw] = got.sent;
  assert.ok(!raw.includes(CANARY) && !raw.includes(b64(CANARY)), raw);
  const sent = JSON.parse(raw);
  const results = sent.messages[2].content[0].content;
  assert.equal(results[0].type, 'text', 'the image that held a value is a text block');
  assert.deepEqual(results[1], body.messages[2].content[0].content[1], 'the clean image is sent as it came');
  assert.deepEqual(sent.messages[3].content.map((block) => block.type), ['thinking', 'tool_use'], 'the thinking block that held a value is dropped');
  assert.equal(sent.messages[3].content[0].thinking, 'Nothing held here.');
  assert.deepEqual(sent.messages.map((message) => message.role), ['user', 'assistant', 'user', 'assistant', 'user']);
  assert.deepEqual(sent.input.map((item) => item.type ?? item.role), ['user', 'user'], 'the reasoning item that held a value is dropped');
  assert.deepEqual(sent.input[0].content.map((block) => block.type), ['input_text', 'input_text']);
  assert.equal(sent.input[1].content[0].type, 'text');
  for (const block of JSON.stringify(sent).match(/"data":"[^"]*"/g) ?? []) assert.match(block, /^"data":"[A-Za-z0-9+/]*={0,2}"$/, 'no base64 is cut inside');
});

test('a file, an audio clip or a document whose data holds a held value is sent as a text block naming what was removed; a thinking block whose signature or a redacted_thinking block whose data holds one is dropped whole; a turn left with no block keeps a text block', async (t) => {
  // MUTATION: blockOf without input_file, file or input_audio cuts "[redacted]" into their base64; a turn whose only
  // block is dropped is sent with an empty content array; a signature or redacted_thinking data is cut inside.
  const b64 = (text) => Buffer.from(text).toString('base64');
  const both = (text) => cut(text).replaceAll(b64(CANARY), '[redacted]');
  const data = b64(`${CANARY}-and-the-rest-of-the-file`);
  const SIG = 'EqQBCkYIBxgCKkBfakeSignatureForTests';
  const body = {
    model: 'm',
    messages: [
      { role: 'user', content: [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } }, { type: 'text', text: 'read it' }] },
      { role: 'assistant', content: [{ type: 'thinking', thinking: `I saw ${CANARY}.`, signature: SIG }] },
      { role: 'user', content: 'go on' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'fine', signature: `${SIG}${CANARY}` }, { type: 'redacted_thinking', data: `opaque${CANARY}opaque` }, { type: 'redacted_thinking', data: 'EmwKAhgBEgyOpaqueAndClean' }, { type: 'text', text: 'ok' }] },
    ],
    input: [
      { role: 'user', content: [{ type: 'input_file', filename: 'a.pdf', file_data: `data:application/pdf;base64,${data}` }, { type: 'input_text', text: 'read it' }] },
      { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: `gAAAA${CANARY}` },
      { role: 'user', content: [{ type: 'file', file: { filename: 'a.pdf', file_data: `data:application/pdf;base64,${data}` } }, { type: 'input_audio', input_audio: { format: 'wav', data } }] },
    ],
  };
  const hooks = { beforeRequest: async () => undefined, afterRequest: async () => {}, cutRequest: both };
  const got = await asked(t, hooks, body);
  assert.equal(got.status, 200, got.text);
  const [raw] = got.sent;
  assert.ok(!raw.includes(CANARY) && !raw.includes(b64(CANARY)), raw);
  const sent = JSON.parse(raw);
  const [document, read] = sent.messages[0].content;
  assert.equal(document.type, 'text');
  assert.match(document.text, /^\[a document was removed here/, 'a document is named a document');
  assert.equal(read.text, 'read it');
  assert.equal(sent.messages[1].content.length, 1, 'a turn whose only block was dropped keeps one block');
  assert.equal(sent.messages[1].content[0].type, 'text');
  assert.match(sent.messages[1].content[0].text, /^\[a thinking block was removed here/);
  assert.deepEqual(sent.messages[3].content, [{ type: 'redacted_thinking', data: 'EmwKAhgBEgyOpaqueAndClean' }, { type: 'text', text: 'ok' }], 'the signed and the redacted thinking that held a value are dropped whole; the clean one is kept as it came');
  assert.deepEqual(sent.input.map((item) => item.type ?? item.role), ['user', 'user'], 'the reasoning item whose encrypted content held a value is dropped');
  const [file, text] = sent.input[0].content;
  assert.deepEqual([file.type, text.type], ['input_text', 'input_text']);
  assert.match(file.text, /^\[a file was removed here/);
  const [chatFile, audio] = sent.input[1].content;
  assert.deepEqual([chatFile.type, audio.type], ['text', 'text']);
  assert.match(chatFile.text, /^\[a file was removed here/);
  assert.match(audio.text, /^\[an audio clip was removed here/);
  const blocks = JSON.stringify(sent);
  for (const field of blocks.match(/"(data|file_data)":"[^"]*"/g) ?? []) assert.match(field, /^"(data|file_data)":"(data:[^,"]*;base64,)?[A-Za-z0-9+/]*={0,2}"$/, 'no base64 is cut inside');
  assert.ok(!/"content":\[\]/.test(blocks), 'no content array is empty');
  assert.ok(!/"text":""/.test(blocks), 'no text block is empty');
});

test('a tool call\'s arguments keep their shape: an argument shaped like a content block is not read as one, and only its held strings are cut', async (t) => {
  // MUTATION: blockOf read inside a tool_use's input drops the reasoning-shaped argument (and its count) and puts a text
  // block in place of the image-shaped one.
  const b64 = (text) => Buffer.from(text).toString('base64');
  const both = (text) => cut(text).replaceAll(b64(CANARY), '[redacted]');
  const data = b64(`${CANARY}-and-the-rest`);
  const input = { note: { type: 'reasoning', summary: `key ${CANARY}`, count: 3 }, items: [{ type: 'image', source: { type: 'base64', data } }, { type: 'thinking', thinking: `saw ${CANARY}`, signature: 'sig' }], content: [{ type: 'thinking', thinking: CANARY, signature: 'sig' }] };
  const body = { model: 'm', messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_0', name: 'save', input }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_0', content: 'ok' }] }] };
  const hooks = { beforeRequest: async () => undefined, afterRequest: async () => {}, cutRequest: both };
  const got = await asked(t, hooks, body);
  assert.equal(got.status, 200, got.text);
  assert.ok(!got.sent[0].includes(CANARY), got.sent[0]);
  const sent = JSON.parse(got.sent[0]).messages[0].content[0].input;
  assert.deepEqual(sent, {
    note: { type: 'reasoning', summary: 'key [redacted]', count: 3 },
    items: [{ type: 'image', source: { type: 'base64', data: `[redacted]${data.slice(b64(CANARY).length)}` } }, { type: 'thinking', thinking: 'saw [redacted]', signature: 'sig' }],
    content: [{ type: 'thinking', thinking: '[redacted]', signature: 'sig' }],
  });
});
