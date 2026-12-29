// Text cut by UTF-16 index can end in half a character: a script's `line.slice(0, 99)` on a line with an emoji leaves a
// lone surrogate. JSON.stringify writes one as a `\udXXX` escape, and the pinned Codex's JSON-RPC reader refuses it
// ("Failed to deserialize JSONRPCMessage: unexpected end of hex escape"), drops the whole message and says nothing more.
// A tool call answered that way was never answered: Codex sent no further request and the turn waited until the run was
// cancelled. Everything the adapter sends Codex is made well formed first (app-server.ts wellFormed): the half character
// becomes U+FFFD and the turn goes on.
//
// The unit tests need no binary. The turns run the pinned binary through the adapter, with a scripted Responses provider
// behind the session's proxy. No network. Without the binary they skip; with AGENTRUN_CODEX_REQUIRE_BINARY=1 (CI) a
// missing one fails.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { codexAdapter } from '@parcha/agentrun-harness-codex';
import * as appServer from '../dist/app-server.js';
import { findCodex } from '../dist/binary.js';
import { verifyCodexBinary } from '../dist/verify.js';

const { AppServer } = appServer;
// By value too: a tree without it sends what it is given, and these tests say what that does.
const wellFormed = appServer.wellFormed ?? ((value) => value);
const binary = verifyCodexBinary(findCodex());
const problem = binary instanceof Error ? binary.message : undefined;
const skip = problem && process.env.AGENTRUN_CODEX_REQUIRE_BINARY !== '1' ? problem : false;
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-well-formed-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));

const HIGH = '\ud83d';
const LOW = '\ude00';
const EMOJI = '\u{1F600}';
/** A line of a file, cut as a script cuts it: by UTF-16 index, through the emoji. */
const CUT = `${'x'.repeat(98)}${EMOJI} and the rest`.slice(0, 99);

test('every string the adapter sends Codex is well formed: a lone surrogate becomes U+FFFD, a whole character stays', () => {
  assert.equal(CUT.at(-1), HIGH, 'setup: the cut leaves half the emoji');
  assert.equal(wellFormed(`a ${HIGH} b`), 'a � b');
  assert.equal(wellFormed(`a ${LOW} b`), 'a � b');
  assert.equal(wellFormed(`${LOW}${HIGH}`), '��', 'a low half before a high half is no pair');
  assert.equal(wellFormed(`a ${EMOJI} b ${HIGH}`), `a ${EMOJI} b �`);
  assert.equal(wellFormed(CUT), `${'x'.repeat(98)}�`);
  const answer = { id: 7, result: { contentItems: [{ type: 'inputText', text: CUT }, { type: 'inputText', text: 'clean' }], success: false } };
  const sent = wellFormed(answer);
  assert.equal(sent.result.contentItems[0].text, `${'x'.repeat(98)}�`);
  assert.deepEqual(sent.result.contentItems[1], answer.result.contentItems[1], 'an unchanged part is unchanged');
  assert.equal(answer.result.contentItems[0].text, CUT, 'the value given is not changed');
  assert.deepEqual(wellFormed({ [`k${HIGH}`]: 1 }), { 'k�': 1 }, 'a key too');
  assert.ok(JSON.stringify(sent).match(/\\ud[89a-f]/i) === null, 'no surrogate escape goes on the wire');
  // What JSON.stringify serializes, not the object's own properties: a schema's toJSON, and a Date's.
  const schema = { type: 'object', toJSON: () => ({ type: 'object', description: `Reads ${CUT}` }) };
  assert.equal(wellFormed({ id: 2, method: 'thread/start', params: { dynamicTools: [{ name: 'read', inputSchema: schema }] } }).params.dynamicTools[0].inputSchema.description, `Reads ${'x'.repeat(98)}\ufffd`, 'text a toJSON returns');
  const at = new Date(0);
  const dated = { at, note: 'ok' };
  assert.equal(wellFormed(dated), dated, 'a toJSON that returns well-formed text leaves the message as it is');
  // Text that spells an escape (a backslash, then "ud83d") is text, not a surrogate: it goes out as written.
  const spelled = { text: `\\ud83d and \\\\ud83d` };
  assert.equal(wellFormed(spelled), spelled);
  assert.deepEqual(wellFormed({ text: `\\${HIGH}` }), { text: '\\\ufffd' }, 'a backslash before a lone half: the half is replaced, the backslash kept');
  const clean = { id: 1, method: 'turn/start', params: { input: [{ type: 'text', text: `ok ${EMOJI}` }], n: 3, on: true, none: null } };
  assert.equal(wellFormed(clean), clean, 'a message with nothing to replace is sent as it is');
});

/** A channel standing in for Codex's stdio: `deliver` puts a line on its stdout; every message the client sends is kept
 *  as the line it would write. */
function channel() {
  const wire = [];
  const queue = [];
  let wake;
  return {
    wire,
    deliver(msg) { queue.push(JSON.stringify(msg)); wake?.(); },
    send(msg) { wire.push(JSON.stringify(msg)); return true; },
    end() {},
    async *lines() { for (;;) { while (queue.length) yield queue.shift(); await new Promise((r) => (wake = r)); } },
    exited: new Promise(() => {}),
    stderrTail: () => '',
  };
}
/** Strings with a lone half at the start, inside, at the end, and a whole pair, each where it can sit in a message. */
const PLACES = [[`${HIGH}start`, '\ufffdstart'], [`mid${LOW}dle`, 'mid\ufffddle'], [`end${HIGH}`, 'end\ufffd'], [`${LOW}${HIGH}`, '\ufffd\ufffd'], [`pair ${EMOJI}`, `pair ${EMOJI}`], [CUT, `${'x'.repeat(98)}\ufffd`]];
/** Text that spells escapes (a backslash, then `ud83d`; two backslashes, then `ud83d`): text, never a surrogate. */
const SPELLED = '\\ud83d and \\\\ude00';
/** A line on the wire holds no surrogate escape (one after an even run of backslashes: after an odd run it is spelled text), and parses back to the expected text where the sent text was. */
const noEscape = (line) => assert.equal(/(?<!\\)(?:\\\\)*\\ud[89a-f][0-9a-f]{2}/i.test(line), false, `a surrogate escape on the wire: ${line.slice(0, 200)}`);

test('every kind of message the client sends Codex goes out well formed: tool answers, approvals, errors, requests (a prompt, a steer) and notifications', async () => {
  for (const [sent, expected] of PLACES) {
    const ch = channel();
    const rpc = new AppServer(ch, {
      onRequest: async (req) => {
        if (req.method === 'item/tool/call') return { contentItems: [{ type: 'inputText', text: sent }, { type: 'inputText', text: 'ok' }, { type: 'inputText', text: SPELLED }, { type: 'inputText', text: `\\${sent}` }], success: false };
        if (req.method === 'item/commandExecution/requestApproval') return { decision: 'decline', reason: { nested: [sent] } };
        throw new Error(sent);
      },
    });
    ch.deliver({ id: 1, method: 'item/tool/call', params: { callId: 'c1', tool: 'read' } });
    ch.deliver({ id: 2, method: 'item/commandExecution/requestApproval', params: { itemId: 'i1' } });
    ch.deliver({ id: 3, method: 'item/unknown', params: {} });
    void rpc.request('turn/start', { threadId: 't', input: [{ type: 'text', text: sent, text_elements: [] }] }).catch(() => {});
    void rpc.request('turn/steer', { threadId: 't', input: [{ type: 'text', text: sent }], meta: { [sent]: sent } }).catch(() => {});
    // What JSON.stringify serializes: a tool's schema with a toJSON, as a host's schema object may have.
    void rpc.request('thread/start', { dynamicTools: [{ name: 'read', inputSchema: { type: 'object', toJSON: () => ({ type: 'object', description: sent }) } }] }).catch(() => {});
    rpc.notify('initialized', { note: sent });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(ch.wire.length, 7, `every message went out: ${ch.wire.length}`);
    for (const line of ch.wire) noEscape(line);
    const byId = new Map(ch.wire.map((l) => JSON.parse(l)).filter((m) => m.id !== undefined && m.method === undefined).map((m) => [m.id, m]));
    const requests = ch.wire.map((l) => JSON.parse(l)).filter((m) => m.method);
    assert.equal(byId.get(1).result.contentItems[0].text, expected, 'a tool answer');
    assert.equal(byId.get(1).result.contentItems[1].text, 'ok');
    assert.equal(byId.get(1).result.contentItems[2].text, SPELLED, 'text that spells an escape goes out as written');
    assert.equal(byId.get(1).result.contentItems[3].text, `\\${expected}`, 'a backslash before the text is kept, and what follows it repaired');
    assert.equal(requests.find((m) => m.method === 'thread/start').params.dynamicTools[0].inputSchema.description, expected, 'text a toJSON returns');
    assert.deepEqual(byId.get(2).result.reason.nested, [expected], 'an approval, nested');
    assert.equal(byId.get(3).error.message, expected, 'an error answer');
    assert.equal(requests.find((m) => m.method === 'turn/start').params.input[0].text, expected, 'a prompt');
    const steer = requests.find((m) => m.method === 'turn/steer').params;
    assert.equal(steer.input[0].text, expected, 'a steer');
    assert.deepEqual(Object.entries(steer.meta), [[expected, expected]], 'a key and its value');
    assert.equal(requests.find((m) => m.method === 'initialized').params.note, expected, 'a notification');
  }
});

test('whole characters of every width go out byte for byte', () => {
  const text = `a é — ${EMOJI} 𝄞 中文 \u{10FFFF} \uFFFD z`;
  const line = JSON.stringify(wellFormed({ result: { contentItems: [{ type: 'inputText', text }] } }));
  assert.equal(Buffer.compare(Buffer.from(line), Buffer.from(JSON.stringify({ result: { contentItems: [{ type: 'inputText', text }] } }))), 0);
});

const usage = { input_tokens: 10, input_tokens_details: null, output_tokens: 2, output_tokens_details: null, total_tokens: 12 };
const sse = (n, items) => [
  { type: 'response.created', response: { id: `resp_${n}` } },
  ...items.map((item) => ({ type: 'response.output_item.done', item })),
  { type: 'response.completed', response: { id: `resp_${n}`, usage } },
].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');

/** One turn: the model calls `read`, whose answer is `answer`, then says "done". How it ended, how many requests Codex
 *  sent, the text Codex gave the model for the call, and the prompt as Codex sent it. Fails at `within` ms when Codex
 *  sends nothing more (the turn would wait for good). */
async function turn({ prompt = 'Read the file.', answer, isError = false, within = 20_000, description = 'Read a file.' }) {
  let n = 0;
  let told;
  let asked;
  const fetch = async (_url, init) => {
    n += 1;
    const input = JSON.parse(String(init?.body ?? '{}')).input ?? [];
    if (n === 1) asked = JSON.stringify(input);
    const out = input.find((it) => it.type === 'function_call_output');
    if (out) told = typeof out.output === 'string' ? out.output : (out.output ?? []).map((p) => p.text ?? '').join('');
    const items = n === 1 ? [{ type: 'function_call', name: 'read', arguments: '{"path":"a.js"}', call_id: 'call_1' }] : [{ type: 'message', role: 'assistant', id: `msg_${n}`, content: [{ type: 'output_text', text: 'done' }] }];
    return new Response(sse(n, items), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const read = { name: 'read', description, inputSchema: { type: 'object', properties: { path: { type: 'string' } } }, replay: 'safe', call: async () => ({ text: answer, isError }) };
  const adapter = codexAdapter({ model: 'gpt-6.3-astra', provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' }, sessionsDir: mkdtempSync(join(ROOT, 'box-')), fetch, binary });
  const spec = { key: 'step:well-formed', label: 'well-formed', system: [], tools: [read], context: 'fresh' };
  const store = memorySessionStore();
  const session = await adapter.open(spec, { writer: await store.open(spec.key), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: () => {} });
  let timer;
  try {
    await session.send(prompt);
    const end = await Promise.race([session.turnEnd(), new Promise((resolve) => (timer = setTimeout(resolve, within, undefined)))]);
    return { end, requests: n, told, asked };
  } finally {
    clearTimeout(timer);
    await Promise.race([session.close().catch(() => {}), new Promise((resolve) => setTimeout(resolve, 5_000))]);
  }
}

test('a tool answer that ends in half an emoji reaches the model with U+FFFD in its place, and the turn goes on', { skip, timeout: 60_000 }, async () => {
  const r = await turn({ answer: `a.js:1 ${CUT}\nScript failed: Offset 451 is beyond end of file (450 lines total)`, isError: true });
  assert.notEqual(r.end, undefined, `Codex sent ${r.requests} request(s) and nothing after the tool's answer: the turn would wait for good`);
  assert.equal(r.end.status, 'completed', `the turn: ${r.end.status} ${r.end.error ?? ''}`);
  assert.equal(r.requests, 2);
  assert.ok(r.told.includes(`${'x'.repeat(98)}�\nScript failed`), `Codex told the model: ${JSON.stringify(r.told.slice(0, 160))}`);
});

test('a prompt holding a lone surrogate reaches the model with U+FFFD in its place', { skip, timeout: 60_000 }, async () => {
  const r = await turn({ prompt: `Look at ${LOW} this.`, answer: 'ok' });
  assert.notEqual(r.end, undefined, `Codex sent ${r.requests} request(s) and nothing after the prompt`);
  assert.equal(r.end.status, 'completed', `the turn: ${r.end.status} ${r.end.error ?? ''}`);
  assert.ok(r.asked.includes('Look at � this.'), 'the prompt as Codex sent it');
});

test('control: a tool answer with whole emoji reaches the model unchanged', { skip, timeout: 60_000 }, async () => {
  const r = await turn({ answer: `a.js:1 ${EMOJI} ${EMOJI}` });
  assert.equal(r.end?.status, 'completed', `the turn: ${r.end?.status} ${r.end?.error ?? ''}`);
  assert.ok(r.told.includes(`a.js:1 ${EMOJI} ${EMOJI}`), `Codex told the model: ${JSON.stringify(r.told)}`);
});

test('a tool whose description holds a lone surrogate is offered with U+FFFD in its place, and the thread starts', { skip, timeout: 60_000 }, async () => {
  const r = await turn({ description: `Reads a file. ${CUT}`, answer: 'ok' });
  assert.notEqual(r.end, undefined, `Codex sent ${r.requests} request(s): the thread never started`);
  assert.equal(r.end.status, 'completed', `the turn: ${r.end.status} ${r.end.error ?? ''}`);
});
