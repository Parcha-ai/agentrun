// A Claude Agent session's attach point (attach.ts): a client is sent the conversation from the journal's transcript,
// then each message the CLI emits; its turns go through the host's door and nothing of its reaches the CLI. The fixtures
// are the pinned CLI's own output for one turn with a host tool (stream-json, as query() runs it) and the transcript it
// wrote, recorded against a stand-in model.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test as nodeTest } from 'node:test';
import { STOPPED_BEGUN_CALL, STOPPED_CALL } from '@parcha/agentrun-kernel/process';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { CLAUDE_ATTACH_HISTORY_MAX, CLAUDE_ATTACH_NOT_OFFERED, CLAUDE_ATTACH_TEXT_ONLY, ClaudeAttachHub, claudeAgentAdapter } from '@parcha/agentrun-harness-claude';
import { fakeAnthropic, fakeSdk } from '@parcha/agentrun-harness-claude/testing';
import { lineMessage, submissionsByUuid } from '../dist/attach.js';
import { uuidFrom } from '../dist/ids.js';
import { resultLine } from '../dist/resume.js';

process.env.AGENTRUN_CLAUDE_AGENT_STANDIN = '1';
const test = (name, fn) => nodeTest(name, { timeout: 60_000 }, fn);
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-claude-attach-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));

const jsonl = (name) => readFileSync(new URL(`fixtures/${name}`, import.meta.url), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
const TRANSCRIPT = jsonl('attach-transcript-cli-2.1.358.jsonl');
const SDK = jsonl('attach-sdk-cli-2.1.358.jsonl');
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** A client that keeps what it is sent, and a door that keeps what it is handed. */
/** `tasks`: keeps the background commands' lists too, which every other test leaves out (one is sent after each history). */
function client(tasks = false) {
  const frames = [];
  return { frames, send: (frame) => {
    if (tasks || frame.message?.subtype !== 'background_tasks_changed') frames.push(structuredClone(frame));
  } };
}
function door({ refuse } = {}) {
  const calls = [];
  return {
    calls,
    submit: async (text, id) => {
      calls.push(['submit', text, id]);
      if (refuse) throw refuse;
    },
    interrupt: async () => void calls.push(['interrupt']),
  };
}
/** What a client is sent as a turn begins. */
const STARTS = { starts: true };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const hubOn = (source = {}) => new ClaudeAttachHub({ history: async () => ({ lines: TRANSCRIPT, submissionOf: () => undefined }), open: () => false, used: () => false, ...source });

test('every joined client gets harness words at notice level and runner messages at info', async () => {
  const hub = hubOn();
  const live = client();
  const joining = client();
  hub.join(live, door());
  await tick();
  hub.join(joining, door());
  hub.message({ type: 'user', message: { role: 'user', content: 'Continue.' }, uuid: 'u1', session_id: 's' }, 'agentrun:continue');
  hub.said('Conversation summarised.');
  await tick();
  for (const { frames } of [live, joining]) {
    assert.deepEqual(frames.slice(1).map(({ message: m }) => [m.type, m.subtype, m.level, m.content]), [
      ['system', 'informational', 'info', 'Continue.'],
      ['system', 'informational', 'notice', 'Conversation summarised.'],
    ]);
  }
});

test('a kept notice (said with keep) reaches every live and joining client once, every client that joins later once, and a second kept notice is ignored', async () => {
  const hub = hubOn();
  const live = client();
  const joining = client();
  hub.join(live, door());
  await tick();
  hub.join(joining, door());
  const first = 'A message that connects a tool server waits. It runs, with everything sent after it, once every terminal on this run is closed.';
  hub.said(first, { keep: true });
  hub.said('A second notice that must not go out.', { keep: true });
  await tick();
  const later = client();
  hub.join(later, door());
  await tick();
  const noticesOf = ({ frames }) => frames.map((f) => f.message).filter((m) => m?.type === 'system' && m?.subtype === 'informational').map((m) => [m.level, m.content]);
  for (const one of [live, joining, later]) {
    assert.deepEqual(noticesOf(one), [['notice', first]]);
  }
});

test('a client that joins is sent the turn as the SDK\'s messages, read from the transcript: no attachment, queue or cost line', async () => {
  const hub = hubOn();
  const one = client();
  hub.join(one, door());
  await tick();
  assert.equal(one.frames.length, 1);
  const [{ history, open, truncated }] = one.frames;
  assert.equal(open, false);
  assert.equal(truncated, undefined);
  assert.deepEqual(history.map((m) => [m.type, typeof m.message.content === 'string' ? m.message.content : m.message.content.map((b) => b.type).join(',')]), [
    ['user', 'please run the tests'],
    ['assistant', 'text'],
    ['assistant', 'tool_use'],
    ['user', 'tool_result'],
    ['assistant', 'text'],
  ]);
  assert.ok(history.every((m) => typeof m.uuid === 'string' && m.parent_tool_use_id === null && typeof m.session_id === 'string'));
  assert.equal(history[2].message.content[0].name, 'mcp__hands__bash', 'the tool keeps its real name: a client renames it for display');
  assert.ok(history[3].tool_use_result !== undefined, 'a tool result keeps the CLI\'s own result');
});

test('each message the CLI emits goes to every client, an answer\'s text in pieces ahead of it; no other stream event, no system message, no cost of the CLI\'s own', async () => {
  const hub = hubOn();
  const [a, b] = [client(), client()];
  hub.join(a, door());
  hub.join(b, door());
  await tick();
  for (const message of SDK) hub.message(message);
  for (const one of [a, b]) {
    assert.deepEqual(one.frames.slice(1).map((f) => f.live ?? f.message.type), [
      STARTS, { id: 'msg_fake_1', at: 0, text: 'I will run the tests in the box first.' }, 'assistant', 'assistant', 'user',
      { id: 'msg_fake_2', at: 0, text: 'All 12 tests pass. Nothing else to do.' }, 'assistant', 'result',
    ]);
    const live = one.frames.slice(1).filter((f) => f.message).map((f) => f.message);
    const result = live.at(-1);
    assert.equal(result.total_cost_usd, 0);
    assert.equal(result.modelUsage, undefined);
    // The CLI's estimate under any other name (2.1.358 repeats it by model in model_usage_since_last_result).
    assert.doesNotMatch(JSON.stringify({ ...result, total_cost_usd: undefined }), /"[^"]*cost[^"]*":/i);
    assert.equal(result.subtype, 'success');
  }
  assert.ok(SDK.some((m) => m.type === 'stream_event') && SDK.some((m) => m.type === 'system'), 'the fixture has both');
});

/** One of the model's own events, as the CLI hands it on; `parent`: the call a sub-agent's works for. */
const event = (value, parent = null) => ({ type: 'stream_event', uuid: 'e', session_id: 's', parent_tool_use_id: parent, event: value });
const begins = (id, parent) => event({ type: 'message_start', message: { id } }, parent);
const writes = (text, index = 0, parent) => event({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } }, parent);

test('the answer being written goes in pieces to the clients that were there when it began; one that joins in its middle is sent it whole', async () => {
  const hub = hubOn();
  const [first, late, gone] = [client(), client(), client()];
  hub.join(first, door());
  const left = hub.join(gone, door());
  await tick();
  hub.message(begins('m-1'));
  hub.message(writes('one '));
  left.close();
  hub.join(late, door());
  await tick();
  hub.message(writes('two', 2));
  hub.message({ type: 'assistant', uuid: 'a-1', session_id: 's', parent_tool_use_id: null, message: { id: 'm-1', content: [{ type: 'text', text: 'one two' }] } });
  hub.message(begins('m-2'));
  hub.message(writes('three'));
  const after = (one) => one.frames.slice(1).map((f) => f.live ?? f.message.uuid);
  assert.deepEqual(after(first), [STARTS, { id: 'm-1', at: 0, text: 'one ' }, { id: 'm-1', at: 2, text: 'two' }, 'a-1', { id: 'm-2', at: 0, text: 'three' }]);
  assert.deepEqual(after(late), [STARTS, 'a-1', { id: 'm-2', at: 0, text: 'three' }], 'never an answer from its middle');
  assert.deepEqual(after(gone), [STARTS, { id: 'm-1', at: 0, text: 'one ' }], 'nothing once it left');
});

test('of the model\'s events only the main thread\'s text goes on as it is written: no thinking, no call\'s input, no sub-agent\'s words, and nothing after the turn\'s end', async () => {
  const hub = hubOn();
  const one = client();
  hub.join(one, door());
  await tick();
  hub.message(writes('of no answer'));
  hub.message(begins('m-1'));
  hub.message(event({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'thought' } }));
  hub.message(event({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{' } }));
  hub.message(begins('m-sub', 'toolu_1'));
  hub.message(writes('a sub-agent\'s', 0, 'toolu_1'));
  hub.message(writes('shown', 2));
  hub.turnStarted();
  hub.turnEnded();
  hub.message(writes('after the stop', 2));
  assert.deepEqual(one.frames.slice(1).map((f) => f.live ?? f.message.type), [STARTS, { id: 'm-1', at: 2, text: 'shown' }, 'result']);
});

test('a message that comes while the history is read is sent after it, once, and one the history holds is not sent again', async () => {
  let release;
  const read = new Promise((resolve) => (release = resolve));
  const hub = hubOn({ history: () => read });
  const one = client();
  hub.join(one, door());
  const held = TRANSCRIPT.find((l) => l.type === 'assistant');
  hub.message({ type: 'assistant', uuid: held.uuid, session_id: 's', parent_tool_use_id: null, message: held.message });
  hub.message({ type: 'assistant', uuid: 'new-one', session_id: 's', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'after' }] } });
  assert.equal(one.frames.length, 0, 'nothing before the history');
  release({ lines: TRANSCRIPT, submissionOf: () => undefined });
  await tick();
  assert.ok(one.frames[0].history);
  assert.deepEqual(one.frames.slice(1).map((f) => f.live ?? f.message.uuid), ['new-one', STARTS]);
});

test('a client\'s turn goes to the door under its own id (a UUID), as text; an image or a refused turn is answered in words', async () => {
  const hub = hubOn();
  const one = client();
  const open = door();
  const attached = hub.join(one, open);
  await tick();
  const uuid = '0d6a9a4e-1c1b-4c55-9a39-2f4b54b0a001';
  attached.receive({ event: { type: 'user', uuid, message: { role: 'user', content: 'run the tests' } }, ack: 'a1' });
  attached.receive({ event: { type: 'user', uuid: 'b2', message: { role: 'user', content: [{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }] } }, ack: 'a2' });
  attached.receive({ event: { type: 'user', uuid: 'c3', message: { role: 'user', content: [{ type: 'image', source: {} }] } }, ack: 'a3' });
  await tick();
  assert.deepEqual(open.calls.map(([, text]) => text), ['run the tests', 'one\ntwo']);
  assert.equal(open.calls[0][2], uuid);
  assert.match(open.calls[1][2], UUID, 'an id that is not a UUID is replaced: the message could not come back under it');
  assert.notEqual(open.calls[1][2], 'b2');
  assert.deepEqual(one.frames.slice(1), [{ ack: 'a1' }, { ack: 'a2' }, { ack: 'a3', error: { message: CLAUDE_ATTACH_TEXT_ONLY } }], 'a client\'s turns are answered in the order it sent them');

  const refused = Object.assign(new Error('agentrun: the message check refused this message'), { envelope: { error: { code: 'message_refused' } } });
  const shut = client();
  const closed = door({ refuse: refused });
  hub.join(shut, closed).receive({ event: { type: 'user', uuid: 'd4', message: { role: 'user', content: 'hi' } }, ack: 'a4' });
  await tick();
  assert.deepEqual(shut.frames.at(-1), { ack: 'a4', error: { message: 'agentrun: the message check refused this message', data: { error: { code: 'message_refused' } } } });
});

test('a repeated id is replaced; a frame with a bad ack, or no event, is dropped', async () => {
  const taken = '7a1c0e52-3b9d-4c55-9a39-2f4b54b0a003';
  const hub = hubOn({ used: (id) => id === taken });
  const one = client();
  const open = door();
  const attached = hub.join(one, open);
  await tick();
  attached.receive({ event: { type: 'user', uuid: 'taken', message: { content: 'again' } } });
  attached.receive({ event: { type: 'user', uuid: 'x', message: { content: 'bad ack' } }, ack: 'has space' });
  attached.receive({ ack: 'a5' });
  attached.receive({ event: [] });
  await tick();
  assert.equal(open.calls.length, 1);
  assert.notEqual(open.calls[0][2], 'taken');
  assert.equal(one.frames.length, 1, 'only the history');
});

test('Esc is the door\'s interrupt; every other control request is refused to its client alone, and reaches nothing', async () => {
  const hub = hubOn();
  const [one, other] = [client(), client()];
  const open = door();
  const attached = hub.join(one, open);
  hub.join(other, door());
  await tick();
  attached.receive({ event: { type: 'control_request', request_id: 'r1', request: { subtype: 'interrupt' } } });
  for (const [id, subtype] of [['r4', 'file_suggestions'], ['r5', 'mcp_status']]) attached.receive({ event: { type: 'control_request', request_id: id, request: { subtype, model: 'sonnet', query: 'no' } } });
  attached.receive({ event: { type: 'control_response', response: { subtype: 'success', request_id: 'x' } } });
  await tick();
  assert.deepEqual(open.calls, [['interrupt']]);
  const answers = one.frames.slice(1).map((f) => f.message.response).sort((x, y) => x.request_id.localeCompare(y.request_id));
  assert.deepEqual(answers, [
    { subtype: 'success', request_id: 'r1' },
    ...['r4', 'r5'].map((id) => ({ subtype: 'error', request_id: id, error: CLAUDE_ATTACH_NOT_OFFERED })),
  ]);
  assert.equal(other.frames.length, 1, 'the other client hears none of it');
});

const asks = (attached, id, request) => attached.receive({ event: { type: 'control_request', request_id: id, request } });
const responses = (one) => one.frames.slice(1).map((f) => f.message.response);
const refused = (id, error = CLAUDE_ATTACH_NOT_OFFERED) => ({ subtype: 'error', request_id: id, error });

const LATER = 'agentrun: the run has nothing to count right now. Ask again after its next answer';

test('file_suggestions is answered with what the door lists, as the terminal takes it; without that function it is refused as before; a list that fails is an empty one', async () => {
  const hub = hubOn();
  const [one, bare, failing] = [client(), client(), client()];
  const asked = [];
  const found = { suggestions: [{ path: 'src/' }, { path: 'src/alpha.ts' }], cwd: '/workspace' };
  const listed = hub.join(one, { ...door(), files: async (query) => (asked.push(query), found) });
  const without = hub.join(bare, door());
  const broken = hub.join(failing, { ...door(), files: () => { throw new Error('the list broke in /srv/runs'); } });
  await tick();
  asks(listed, 'r1', { subtype: 'file_suggestions', query: 'al' });
  asks(listed, 'r2', { subtype: 'file_suggestions', query: 7 });
  asks(without, 'r3', { subtype: 'file_suggestions', query: 'al' });
  asks(broken, 'r4', { subtype: 'file_suggestions', query: 'al' });
  await tick();
  assert.deepEqual(asked, ['al', '']);
  assert.deepEqual(responses(one), ['r1', 'r2'].map((id) => ({ subtype: 'success', request_id: id, response: found })));
  assert.deepEqual(responses(bare), [refused('r3')]);
  assert.deepEqual(responses(failing), [{ subtype: 'success', request_id: 'r4', response: { suggestions: [] } }]);
});

test('a slow list of files holds back none of the client\'s next requests: a stop goes at once, and the list is answered when it comes', async () => {
  const hub = hubOn();
  const one = client();
  let list;
  const open = { ...door(), files: () => new Promise((resolve) => (list = resolve)) };
  const attached = hub.join(one, open);
  await tick();
  asks(attached, 'r1', { subtype: 'file_suggestions', query: 'al' });
  asks(attached, 'r2', { subtype: 'interrupt' });
  await tick();
  assert.deepEqual(open.calls, [['interrupt']]);
  assert.deepEqual(responses(one), [{ subtype: 'success', request_id: 'r2' }]);
  list({ suggestions: [], cwd: '/workspace' });
  await tick();
  assert.deepEqual(responses(one).map((r) => r.request_id), ['r2', 'r1']);
});

const SQUARE = { color: 'c', isFilled: true, categoryName: 'Messages', tokens: 5, percentage: 1, squareFullness: 0.5 };
const FULL = {
  model: 'the-run-s-model', categories: [{ id: 'messages', name: 'Messages', tokens: 7, color: 'c', kind: 'used' }], totalTokens: 7, maxTokens: 100, rawMaxTokens: 100, percentage: 7,
  gridRows: [[SQUARE]], autoCompactThreshold: 90, isAutoCompactEnabled: true, memoryFiles: [], mcpTools: [], agents: [], apiUsage: null,
};

test('get_context_usage is answered with what the run\'s program says, to its client alone; with a detail it is refused, and with no program to ask, or when the count fails, it says to ask again', async () => {
  const hub = hubOn({ model: FULL.model });
  const [one, other] = [client(), client()];
  const attached = hub.join(one, door());
  hub.join(other, door());
  await tick();
  asks(attached, 'none', { subtype: 'get_context_usage' });
  let asked = 0;
  hub.context = async () => (asked++, FULL);
  asks(attached, 'r1', { subtype: 'get_context_usage' });
  asks(attached, 'memory', { subtype: 'get_context_usage', detail: 'full' });
  await tick();
  hub.context = async () => {
    throw new Error('no such method');
  };
  asks(attached, 'fails', { subtype: 'get_context_usage' });
  await tick();
  assert.equal(asked, 1);
  assert.deepEqual(responses(one).sort((x, y) => x.request_id.localeCompare(y.request_id)), [
    refused('fails', LATER),
    refused('memory'),
    refused('none', LATER),
    { subtype: 'success', request_id: 'r1', response: FULL },
  ]);
  assert.equal(other.frames.length, 1, 'the other client hears none of it');
});

test('the answer to get_context_usage says how full the context is, by kind, and names no file, tool or server; an answer of another shape is refused', async () => {
  const hub = hubOn({ model: FULL.model });
  const one = client();
  const attached = hub.join(one, door());
  await tick();
  hub.context = async () => ({
    ...FULL,
    model: 'the-program-s-name',
    categories: [{ ...FULL.categories[0], note: 'NAMED' }], gridRows: [[{ ...SQUARE, note: 'NAMED' }]],
    memoryFiles: [{ path: '/NAMED/CLAUDE.md', type: 'Project', tokens: 1 }],
    mcpTools: [{ name: 'mcp__NAMED__run', serverName: 'NAMED', tokens: 1, isLoaded: true }],
    agents: [{ agentType: 'NAMED', source: 'user', path: '/NAMED/a.md', tokens: 1 }],
    skills: { totalSkills: 1, includedSkills: 1, tokens: 1, skillFrontmatter: [{ name: 'NAMED', source: 'user', path: '/NAMED/s.md', tokens: 1 }] },
    systemPromptSections: [{ name: 'NAMED', tokens: 1 }], messageBreakdown: { toolCallsByType: [{ name: 'NAMED' }] },
    apiUsage: { input_tokens: 1 }, laterField: 'NAMED',
  });
  asks(attached, 'r1', { subtype: 'get_context_usage' });
  await tick();
  hub.context = async () => ({ totalTokens: 7, maxTokens: 100 });
  asks(attached, 'r2', { subtype: 'get_context_usage' });
  await tick();
  assert.deepEqual(JSON.parse(JSON.stringify(responses(one))), [{ subtype: 'success', request_id: 'r1', response: FULL }, refused('r2')]);
});

test('a stop sent after a context question that is never answered still reaches the door', async () => {
  const hub = hubOn();
  let asked = false;
  hub.context = () => ((asked = true), new Promise(() => {}));
  const open = door();
  const attached = hub.join(client(), open);
  await tick();
  asks(attached, 'r1', { subtype: 'get_context_usage' });
  asks(attached, 'esc', { subtype: 'interrupt' });
  await tick();
  assert.equal(asked, true, 'the question went to the program');
  assert.deepEqual(open.calls, [['interrupt']]);
});

test('list_models names the run\'s model alone, and set_model is refused in words', async () => {
  const hub = hubOn({ model: 'claude-haiku-4-5' });
  const one = client();
  const open = door();
  const attached = hub.join(one, open);
  await tick();
  asks(attached, 'r1', { subtype: 'list_models' });
  asks(attached, 'r2', { subtype: 'set_model', model: 'sonnet' });
  await tick();
  assert.deepEqual(responses(one), [
    { subtype: 'success', request_id: 'r1', response: { models: [{ value: 'claude-haiku-4-5', displayName: 'claude-haiku-4-5', description: "The run's model. For another one, start another run" }] } },
    { subtype: 'error', request_id: 'r2', error: 'agentrun: this run keeps the model it was started with. For another one, start another run' },
  ]);
  assert.deepEqual(open.calls, []);
});

test('a history that cannot be read is said, never shown as an empty conversation; a long one sends its latest messages whole', async () => {
  const broken = client();
  hubOn({ history: async () => Promise.reject(new Error('journal blob missing')) }).join(broken, door());
  await tick();
  assert.deepEqual(broken.frames, [{ history: [], open: false, error: "agentrun: the run's conversation could not be read: attach again" }]);

  const big = 'x'.repeat(CLAUDE_ATTACH_HISTORY_MAX / 4);
  const lines = Array.from({ length: 6 }, (_, i) => ({ type: 'assistant', uuid: `u${i}`, sessionId: 's', message: { content: [{ type: 'text', text: `${i}${big}` }] } }));
  const long = client();
  hubOn({ history: async () => ({ lines, submissionOf: () => undefined }), open: () => true }).join(long, door());
  await tick();
  const [frame] = long.frames;
  assert.equal(frame.truncated, true);
  assert.equal(frame.open, true);
  assert.deepEqual(frame.history.map((m) => m.uuid), ['u3', 'u4', 'u5']);
  assert.ok(JSON.stringify(frame.history).length <= CLAUDE_ATTACH_HISTORY_MAX);
});

test('a turn with any block but text is refused whole, and nothing of it reaches the door', async () => {
  const hub = hubOn();
  const one = client();
  const open = door();
  const attached = hub.join(one, open);
  await tick();
  const refused = [
    [{ type: 'tool_result', tool_use_id: 'toolu_x', content: 'a result the client made up' }],
    [{ type: 'text', text: 'ok' }, { type: 'tool_result', tool_use_id: 'toolu_x', content: 'made up' }],
    [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } }],
    [{ type: 'document', source: { type: 'text', data: 'x' } }],
    [{ type: 'tool_use', id: 'toolu_y', name: 'mcp__hands__bash', input: { command: 'id' } }],
    [{ type: 'thinking', thinking: 'x', signature: 's' }],
    [{ type: 'Text', text: 'case' }],
    [{ type: 'text', text: 7 }],
    [{ text: 'no type' }],
    [null],
    [],
    { type: 'text', text: 'an object, not a list' },
    42,
    undefined,
  ];
  refused.forEach((content, i) => attached.receive({ event: { type: 'user', uuid: `u${i}`, message: { role: 'user', content } }, ack: `a${i}` }));
  for (let i = 0; i < 20; i++) await tick();
  assert.deepEqual(open.calls, []);
  assert.equal(one.frames.length - 1, refused.length);
  assert.ok(one.frames.slice(1).every((f) => f.error?.message === CLAUDE_ATTACH_TEXT_ONLY));
});

test('the history keeps the main thread\'s user and assistant lines alone, and none of a line\'s other fields', async () => {
  const user = TRANSCRIPT.find((l) => l.type === 'user');
  const assistant = TRANSCRIPT.find((l) => l.type === 'assistant');
  const lines = [
    { ...user, uuid: 'side', isSidechain: true },
    { ...assistant, uuid: 'side2', isSidechain: true },
    { ...user, uuid: 'meta', isMeta: true },
    { ...user, uuid: undefined },
    { ...user, uuid: 'no-message', message: undefined },
    { type: 'system', uuid: 'sys', content: '/a/runner/folder' },
    { type: 'summary', uuid: 'sum', summary: 'x' },
    { type: 'attachment', uuid: 'att' },
    { ...user, uuid: 'keep' },
  ];
  const one = client();
  hubOn({ history: async () => ({ lines, submissionOf: () => undefined }) }).join(one, door());
  await tick();
  assert.deepEqual(one.frames[0].history.map((m) => m.uuid), ['keep']);
  assert.deepEqual(Object.keys(one.frames[0].history[0]).sort(), ['message', 'parent_tool_use_id', 'session_id', 'timestamp', 'type', 'uuid'], 'no cwd, branch, version or other field of the line');
});

test('a history says a long tool result as its size, with none of its text; a short one, and what was asked and answered, stay whole', async () => {
  const result = (uuid, content, toolUseResult = content) => ({ type: 'user', uuid, sessionId: 's', toolUseResult, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t-${uuid}`, content }] } });
  const file = 'line of a file\n'.repeat(4_000);
  const answer = { type: 'assistant', uuid: 'a', sessionId: 's', message: { role: 'assistant', content: [{ type: 'text', text: file }] } };
  const lines = [result('long', file), result('blocks', [{ type: 'text', text: file }]), result('copy', 'edited', { originalFile: file }), result('short', 'ok'), answer];
  const one = client();
  hubOn({ history: async () => ({ lines, submissionOf: () => undefined }) }).join(one, door());
  await tick();
  const { history } = one.frames[0];
  const [long, blocks, copy, short, said] = history;
  for (const cut of [long, blocks]) {
    assert.match(cut.message.content[0].content, /^\[\d+ characters, not shown again here: read them in the console\]$/);
    assert.equal(cut.message.content[0].tool_use_id, `t-${cut.uuid}`, 'still under its call');
    assert.ok(!JSON.stringify(cut).includes('line of a file'), 'none of its text, the CLI\'s own copy among it');
  }
  assert.equal(copy.message.content[0].content, 'edited');
  assert.equal(copy.tool_use_result, undefined, 'a long copy goes, its short result stays');
  assert.deepEqual([short.message.content[0].content, short.tool_use_result], ['ok', 'ok']);
  assert.equal(said.message.content[0].text, file);
});

test('the history\'s cap counts bytes: a history of wide characters stays under it on the wire', async () => {
  const each = Math.floor(CLAUDE_ATTACH_HISTORY_MAX / 12) * 3 - 300;
  const lines = Array.from({ length: 8 }, (_, i) => ({ type: 'assistant', uuid: `m${i}`, sessionId: 's', message: { role: 'assistant', content: [{ type: 'text', text: '漢'.repeat(each / 3) }] } }));
  const one = client();
  hubOn({ history: async () => ({ lines, submissionOf: () => undefined }) }).join(one, door());
  await tick();
  const [frame] = one.frames;
  assert.equal(frame.truncated, true);
  assert.ok(frame.history.length > 0 && frame.history.length < 8);
  assert.ok(Buffer.byteLength(JSON.stringify(frame)) <= CLAUDE_ATTACH_HISTORY_MAX + 100, `${Buffer.byteLength(JSON.stringify(frame))} bytes`);
});

test('a single message over the history limit has its long strings replaced as their size instead of dropping history', async (t) => {
  const user = (uuid, text) => ({ type: 'user', uuid, sessionId: 's', message: { role: 'user', content: text } });
  const assistant = (uuid, content) => ({ type: 'assistant', uuid, sessionId: 's', message: { role: 'assistant', content } });
  const toolResult = (uuid, toolUseId, content) => ({ type: 'user', uuid, sessionId: 's', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content }] } });
  const marker = 'large-body-line\n';
  const huge = marker.repeat(Math.ceil((CLAUDE_ATTACH_HISTORY_MAX + 16_000) / marker.length));
  const medium = marker.repeat(Math.floor(100_000 / marker.length));
  const wide = '漢'.repeat(50_000); // 50,000 chars (< 128 KB), 150,000 UTF-8 bytes (> 128 KB)
  const omitted = (text) => `[${text.length} characters, not shown again here: read them in the console]`;

  const fetchHistory = async (lines) => {
    const one = client();
    hubOn({ history: async () => ({ lines, submissionOf: () => undefined }) }).join(one, door());
    await tick();
    return one.frames[0];
  };

  await t.test('large call as the latest message', async () => {
    const lines = [
      user('u1', 'write the file'),
      assistant('a1', [{ type: 'text', text: 'writing it now' }]),
      assistant('a2', [{ type: 'tool_use', id: 'toolu_1', name: 'write', input: { path: 'out.txt', content: huge } }]),
    ];
    const frame = await fetchHistory(lines);
    assert.deepEqual(frame.history.map((m) => m.uuid), ['u1', 'a1', 'a2']);
    assert.equal(frame.truncated, undefined);
    assert.ok(!JSON.stringify(frame).includes(marker));
    const call = frame.history[2].message.content[0];
    assert.deepEqual([call.type, call.id, call.name, call.input.path, call.input.content], ['tool_use', 'toolu_1', 'write', 'out.txt', omitted(huge)]);
    assert.ok(Buffer.byteLength(JSON.stringify(frame)) <= CLAUDE_ATTACH_HISTORY_MAX);
    assert.equal(lines[2].message.content[0].input.content, huge, 'transcript line is unchanged');
  });

  await t.test('large call, then its result and an answer', async () => {
    const lines = [
      user('u1', 'write the file'),
      assistant('a1', [{ type: 'tool_use', id: 'toolu_2', name: 'write', input: { path: 'src/app.ts', content: huge } }]),
      toolResult('r1', 'toolu_2', 'ok'),
      assistant('a2', [{ type: 'text', text: 'done' }]),
    ];
    const frame = await fetchHistory(lines);
    assert.deepEqual(frame.history.map((m) => m.uuid), ['u1', 'a1', 'r1', 'a2']);
    assert.equal(frame.truncated, undefined);
    assert.ok(!JSON.stringify(frame).includes(marker));
    const call = frame.history[1].message.content[0];
    assert.deepEqual([call.id, call.name, call.input.path, call.input.content], ['toolu_2', 'write', 'src/app.ts', omitted(huge)]);
    assert.equal(frame.history[2].message.content[0].tool_use_id, 'toolu_2');
    assert.ok(Buffer.byteLength(JSON.stringify(frame)) <= CLAUDE_ATTACH_HISTORY_MAX);
  });

  await t.test('large answer as the latest message', async () => {
    const thought = 'thinking-line\n'.repeat(400);
    const lines = [
      user('u1', 'explain'),
      assistant('a1', [{ type: 'thinking', thinking: thought }, { type: 'text', text: huge }]),
    ];
    const frame = await fetchHistory(lines);
    assert.deepEqual(frame.history.map((m) => m.uuid), ['u1', 'a1']);
    assert.equal(frame.truncated, undefined);
    assert.ok(!JSON.stringify(frame).includes(marker));
    assert.ok(!JSON.stringify(frame).includes('thinking-line'));
    assert.deepEqual(frame.history[1].message.content, [
      { type: 'thinking', thinking: omitted(thought) },
      { type: 'text', text: omitted(huge) },
    ]);
    assert.ok(Buffer.byteLength(JSON.stringify(frame)) <= CLAUDE_ATTACH_HISTORY_MAX);
  });

  await t.test('large call with its long text inside a list inside its input', async () => {
    const lines = [
      user('u1', 'edit the file'),
      assistant('a1', [{ type: 'tool_use', id: 'toolu_3', name: 'edit', input: { path: 'src/index.ts', edits: [{ oldText: 'old', newText: huge }], tags: ['keep', huge] } }]),
    ];
    const frame = await fetchHistory(lines);
    assert.deepEqual(frame.history.map((m) => m.uuid), ['u1', 'a1']);
    assert.equal(frame.truncated, undefined);
    assert.ok(!JSON.stringify(frame).includes(marker));
    const call = frame.history[1].message.content[0];
    assert.deepEqual([call.id, call.name, call.input.path], ['toolu_3', 'edit', 'src/index.ts']);
    assert.deepEqual(call.input.edits, [{ oldText: 'old', newText: omitted(huge) }]);
    assert.deepEqual(call.input.tags, ['keep', omitted(huge)]);
    assert.ok(Buffer.byteLength(JSON.stringify(frame)) <= CLAUDE_ATTACH_HISTORY_MAX);
  });

  await t.test('large first message, a plain text', async () => {
    const frame = await fetchHistory([user('u1', huge), assistant('a1', [{ type: 'text', text: 'read' }])]);
    assert.deepEqual(frame.history.map((m) => m.message.content), [omitted(huge), [{ type: 'text', text: 'read' }]]);
    assert.equal(frame.truncated, undefined);
  });

  await t.test('a call of 100 KB, alone under the limit, comes whole', async () => {
    const lines = [
      user('u1', 'write medium file'),
      assistant('a1', [{ type: 'tool_use', id: 'toolu_4', name: 'write', input: { path: 'med.txt', content: medium } }]),
    ];
    const frame = await fetchHistory(lines);
    assert.deepEqual(frame.history.map((m) => m.uuid), ['u1', 'a1']);
    assert.equal(frame.truncated, undefined);
    assert.equal(frame.history[1].message.content[0].input.content, medium);
    assert.ok(Buffer.byteLength(JSON.stringify(frame)) <= CLAUDE_ATTACH_HISTORY_MAX);
  });

  await t.test('wide characters: under the limit in characters, over it in UTF-8 bytes', async () => {
    assert.ok(wide.length < CLAUDE_ATTACH_HISTORY_MAX && Buffer.byteLength(wide) > CLAUDE_ATTACH_HISTORY_MAX);
    const lines = [
      user('u1', 'translate'),
      assistant('a1', [{ type: 'text', text: wide }]),
    ];
    const frame = await fetchHistory(lines);
    assert.deepEqual(frame.history.map((m) => m.uuid), ['u1', 'a1']);
    assert.equal(frame.truncated, undefined);
    assert.ok(!JSON.stringify(frame).includes('漢'));
    assert.equal(frame.history[1].message.content[0].text, omitted(wide));
    assert.ok(Buffer.byteLength(JSON.stringify(frame)) <= CLAUDE_ATTACH_HISTORY_MAX);
  });
});

test('a client\'s turn under an id already sent, or already in the session, goes under a new one', async () => {
  const ids = { live: '11111111-1111-4111-8111-111111111111', journal: '22222222-2222-4222-8222-222222222222', fresh: '33333333-3333-4333-8333-333333333333' };
  const hub = hubOn({ used: (id) => id === ids.journal });
  const one = client();
  const open = door();
  const attached = hub.join(one, open);
  await tick();
  hub.message({ type: 'assistant', uuid: ids.live, session_id: 's', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'hi' }] } });
  for (const [name, uuid] of Object.entries(ids)) attached.receive({ event: { type: 'user', uuid, message: { content: name } } });
  for (let i = 0; i < 5; i++) await tick();
  assert.deepEqual(open.calls.map(([, text, id]) => [text, id === ids[text]]), [['live', false], ['journal', false], ['fresh', true]]);
});

test('two clients\' turns under one id at once: the second goes under a new one', async () => {
  const hub = hubOn();
  let release;
  const slow = new Promise((resolve) => (release = resolve));
  const calls = [];
  const shared = { submit: async (text, id) => { calls.push([text, id]); await slow; }, interrupt: async () => {} };
  const a = hub.join(client(), shared);
  const b = hub.join(client(), shared);
  await tick();
  const uuid = '44444444-4444-4444-8444-444444444444';
  a.receive({ event: { type: 'user', uuid, message: { content: 'a' } } });
  b.receive({ event: { type: 'user', uuid, message: { content: 'b' } } });
  for (let i = 0; i < 5; i++) await tick();
  release();
  assert.deepEqual(calls.map(([text]) => text), ['a', 'b']);
  assert.equal(calls[0][1], uuid);
  assert.notEqual(calls[1][1], uuid, 'the id is taken as the first turn goes to the door, before it answers');
});

test('a message sent live before a client joins, not yet in the journal, reaches it after the history, once', async () => {
  const hub = hubOn({ history: async () => ({ lines: TRANSCRIPT.filter((l) => l.type !== 'assistant' || l.uuid !== last.uuid), submissionOf: () => undefined }) });
  const last = TRANSCRIPT.findLast((l) => l.type === 'assistant');
  const first = TRANSCRIPT.find((l) => l.type === 'assistant');
  hub.message({ type: 'assistant', uuid: first.uuid, session_id: 's', parent_tool_use_id: null, message: first.message });
  hub.message({ type: 'assistant', uuid: last.uuid, session_id: 's', parent_tool_use_id: null, message: last.message });
  hub.message({ type: 'result', subtype: 'success', uuid: 'r1', session_id: 's', total_cost_usd: 1 });
  const one = client();
  hub.join(one, door());
  await tick();
  assert.ok(one.frames[0].history.some((m) => m.uuid === first.uuid));
  assert.ok(!one.frames[0].history.some((m) => m.uuid === last.uuid));
  assert.deepEqual(one.frames.slice(1).map((f) => f.message.uuid), [last.uuid], 'the one the journal lacks, after the history; no past result');
});

test('a client\'s answers wait for its history: an ack never comes first', async () => {
  let read;
  const reading = new Promise((resolve) => (read = resolve));
  const hub = hubOn({ history: async () => { await reading; return { lines: [], submissionOf: () => undefined }; } });
  const one = client();
  const attached = hub.join(one, door());
  attached.receive({ event: { type: 'user', uuid: '55555555-5555-4555-8555-555555555555', message: { content: 'early' } }, ack: 'e1' });
  attached.receive({ event: { type: 'control_request', request_id: 'q1', request: { subtype: 'interrupt' } }, ack: 'e2' });
  for (let i = 0; i < 5; i++) await tick();
  assert.deepEqual(one.frames, [], 'nothing before the history');
  read();
  for (let i = 0; i < 5; i++) await tick();
  assert.ok('history' in one.frames[0]);
  assert.deepEqual(one.frames.slice(1).map((f) => f.ack ?? f.message?.type).sort(), ['control_response', 'e1', 'e2']);
});

test('a message taken mid-turn is in the history as the user message it was, under its id', async () => {
  const submission = '66666666-6666-4666-8666-666666666666';
  const cli = '77777777-7777-4777-8777-777777777777';
  const lines = [
    { type: 'attachment', uuid: 'a1', sessionId: 's', attachment: { type: 'queued_command', prompt: 'also check the docs', source_uuid: cli } },
    { type: 'attachment', uuid: 'a2', sessionId: 's', attachment: { type: 'queued_command', prompt: 'a forwarded note', source_uuid: 'x', isMeta: true } },
    { type: 'attachment', uuid: 'a3', sessionId: 's', attachment: { type: 'queued_command', prompt: 'a sub-agent\'s', source_uuid: 'y' }, isSidechain: true },
  ];
  const one = client();
  hubOn({ history: async () => ({ lines, submissionOf: (uuid) => (uuid === cli ? submission : undefined) }) }).join(one, door());
  await tick();
  assert.deepEqual(one.frames[0].history, [{ type: 'user', message: { role: 'user', content: 'also check the docs' }, uuid: submission, session_id: 's', parent_tool_use_id: null }]);
});

test('messages the CLI joined into one are in the history once: a client that joins later is not sent the earlier ones again after it', async () => {
  const typed = '88888888-8888-4888-8888-888888888888';
  const ids = submissionsByUuid([typed, 'host-1', 'host-2']);
  const sent = [typed, 'host-1', 'host-2'].map(uuidFrom);
  const line = { type: 'user', uuid: sent[2], mergedSendUuids: sent.slice(0, 2), sessionId: 's', message: { role: 'user', content: 'one\ntwo\nthree' } };
  const hub = hubOn({ history: async () => ({ lines: [line], submissionOf: (uuid) => ids.get(uuid) }) });
  const live = client();
  hub.join(live, door());
  await tick();
  ['one', 'two', 'three'].forEach((content, i) => hub.message({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, uuid: sent[i], session_id: 's' }, ids.get(sent[i])));
  assert.deepEqual(live.frames.slice(1).map((f) => f.message.message.content), ['one', 'two', 'three'], 'a client that was there drew each');
  const later = client();
  hub.join(later, door());
  await tick();
  assert.deepEqual(later.frames[0].history.map((m) => m.message.content), ['one\ntwo\nthree']);
  assert.equal(later.frames.length, 1, 'none is sent again after the history');
});

test('a prompt a recovery message carried is under its submission\'s id in the history and live alike: sent once', async () => {
  const submission = '55555555-5555-4555-8555-555555555555';
  const ids = submissionsByUuid([submission, 'host-id']);
  assert.deepEqual([ids.get(uuidFrom(submission)), ids.get(uuidFrom(`note:${submission}`)), ids.get(uuidFrom('note:host-id'))], [submission, submission, 'host-id']);
  // An id that is another's `note:` form keeps its own line, in either order.
  for (const order of [[`note:${submission}`, submission], [submission, `note:${submission}`]]) assert.equal(submissionsByUuid(order).get(uuidFrom(`note:${submission}`)), `note:${submission}`);
  const note = uuidFrom(`note:${submission}`);
  const line = { type: 'user', uuid: note, sessionId: 's', message: { role: 'user', content: 'The run was moved; go on.\n\nfix the build' } };
  const hub = hubOn({ history: async () => ({ lines: [line], submissionOf: (uuid) => ids.get(uuid) }) });
  // Sent live as the harness sends it (under its first submission), before the client joins, the journal already holding it.
  hub.message({ type: 'user', message: line.message, parent_tool_use_id: null, uuid: note, session_id: 's' }, submission);
  const one = client();
  hub.join(one, door());
  await tick();
  assert.deepEqual(one.frames[0].history.map((m) => m.uuid), [submission]);
  assert.equal(one.frames.length, 1, 'not sent again after the history');
});

test('prompts a stop left unread, said again in one message: the clients that drew them are sent nothing, and one that joins later is sent them once, the journal holding that message or not', async () => {
  const typed = ['66666666-6666-4666-8666-666666666666', '77777777-7777-4777-8777-777777777777'];
  for (const sent of [typed.slice(0, 1), typed, ['agentrun:command:7'], ['agentrun:command:7', 'agentrun:command:8']]) {
    const uuid = uuidFrom(`note:${sent[0]}`);
    const lines = [];
    const ids = submissionsByUuid(sent);
    const hub = hubOn({ history: async () => ({ lines: [...lines], submissionOf: (one) => ids.get(one) }) });
    const user = (id, content, first, carried) => hub.message({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, uuid: id, session_id: 's' }, first, carried);
    const here = client();
    hub.join(here, door());
    await tick();
    for (const id of sent) user(uuidFrom(id), `words of ${id}`, id, [id]);
    // Twice: a second stop left them unread again.
    const both = sent.map((id) => `words of ${id}`).join('\n\n');
    for (let i = 0; i < 2; i += 1) user(uuid, both, sent[0], sent);
    const drawn = (one) => one.frames.flatMap((f) => [...(f.history ?? []), f.message]).filter(Boolean).map((m) => m.message.content).join('\n');
    const times = (one) => sent.map((id) => drawn(one).split(`words of ${id}`).length - 1);
    const once = sent.map(() => 1);
    assert.deepEqual(times(here), once, `drawn once: ${sent}`);
    for (const held of [false, true]) {
      if (held) lines.push({ type: 'user', uuid, sessionId: 's', message: { role: 'user', content: both } });
      const later = client();
      hub.join(later, door());
      await tick();
      assert.deepEqual(times(later), once, `a later client, held by the journal ${held}: ${sent}`);
    }
    // One of them new to the clients: all of it is sent.
    user('new', `${both}\n\nmore`, 'agentrun:command:9', ['agentrun:command:9', ...sent]);
    assert.match(drawn(here), /more$/);
  }
});

test('a message sent again under a new id, its turn having failed before the model had it, is drawn once, by the clients that drew it and by one that joins later', async () => {
  for (const sent of ['66666666-6666-4666-8666-666666666666', 'agentrun:command:7']) {
    const again = `${sent}:77777777-7777-4777-8777-777777777777`;
    const lines = [];
    const ids = submissionsByUuid([sent, again]);
    const hub = hubOn({ history: async () => ({ lines: [...lines], submissionOf: (one) => ids.get(one) }) });
    const here = client();
    hub.join(here, door());
    await tick();
    for (const id of [sent, again]) hub.message({ type: 'user', message: { role: 'user', content: 'one more' }, parent_tool_use_id: null, uuid: uuidFrom(id), session_id: 's' }, id, [id]);
    const drawn = (one) => one.frames.flatMap((f) => [...(f.history ?? []), f.message]).filter((m) => m?.type === 'user');
    assert.equal(drawn(here).length, 1, `drawn once: ${sent}`);
    for (const held of [false, true]) {
      if (held) lines.push({ type: 'user', uuid: uuidFrom(again), sessionId: 's', message: { role: 'user', content: 'one more' } });
      const later = client();
      hub.join(later, door());
      await tick();
      assert.equal(drawn(later).length, 1, `a later client, held by the journal ${held}: ${sent}`);
      assert.equal(drawn(later)[0].uuid, drawn(here)[0].uuid, `a client that drew it and comes back knows it by its id, held by the journal ${held}: ${sent}`);
      if (sent.startsWith('6')) assert.equal(drawn(later)[0].uuid, sent, 'under the id its client typed it with');
    }
  }
});

test('the list of tasks holds each sub-agent while it works, beside the commands, and none past the turn', async () => {
  const hub = new ClaudeAttachHub({ history: async () => ({ lines: [], submissionOf: () => undefined }), open: () => false, used: () => false });
  const seen = [];
  hub.join({ send: (frame) => frame.message && seen.push(frame.message.tasks.map((one) => [one.task_type, one.description])) }, { submit: async () => {}, interrupt: async () => {} });
  await new Promise((r) => setTimeout(r, 10));
  hub.background([{ task_id: 'b', description: 'npm test' }]);
  hub.child({ id: 'c1', title: 'Look', state: 'running' });
  hub.child({ id: 'c2', title: 'Read', state: 'running' });
  hub.child({ id: 'c1', title: 'Look', state: 'idle' });
  hub.turnEnded();
  const bash = ['local_bash', 'npm test'];
  assert.deepEqual(seen, [[], [bash], [bash, ['local_agent', 'Look']], [bash, ['local_agent', 'Look'], ['local_agent', 'Read']], [bash, ['local_agent', 'Read']], [bash]]);
});

test('a sub-agent\'s message is not sent live, as the history leaves it out', async () => {
  const hub = hubOn();
  const one = client();
  hub.join(one, door());
  await tick();
  hub.message({ type: 'assistant', uuid: 'sub', parent_tool_use_id: 'toolu_task', session_id: 's', message: { content: [{ type: 'text', text: 'sub' }] } });
  hub.message({ type: 'assistant', uuid: 'main', parent_tool_use_id: null, session_id: 's', message: { content: [{ type: 'text', text: 'main' }] } });
  assert.deepEqual(one.frames.slice(1).map((f) => f.message.uuid), ['main']);
});

test('a stop goes at once, even while the door holds a turn back until the running one ends; the held turn is stopped once taken', async () => {
  const hub = hubOn();
  let endTurn;
  const running = new Promise((resolve) => (endTurn = resolve));
  const calls = [];
  // A door that takes a turn only once the running turn ends (as a session's send does), and whose stop ends it.
  const attached = hub.join(client(), {
    submit: async (text) => {
      calls.push(`submit ${text}`);
      await running;
      calls.push('taken');
    },
    interrupt: async () => {
      calls.push('interrupt');
      endTurn();
    },
  });
  await tick();
  attached.receive({ event: { type: 'user', uuid: '99999999-9999-4999-8999-999999999999', message: { content: 'go' } } });
  await tick();
  attached.receive({ event: { type: 'control_request', request_id: 'esc', request: { subtype: 'interrupt' } } });
  for (let i = 0; i < 10; i++) await tick();
  assert.deepEqual(calls, ['submit go', 'interrupt', 'taken', 'interrupt'], 'the stop reached the door while the turn was held back, then again once it was taken');
});

test('a stop whose door answers that it found what it stops goes once, also with a turn the door still holds back', async () => {
  const hub = hubOn();
  let take;
  const taking = new Promise((resolve) => (take = resolve));
  const calls = [];
  const attached = hub.join(client(), {
    submit: async (text) => {
      calls.push(`submit ${text}`);
      if (text === 'go') await taking;
    },
    interrupt: async () => (calls.push('interrupt'), true),
  });
  await tick();
  attached.receive({ event: { type: 'user', uuid: '99999999-9999-4999-8999-999999999999', message: { content: 'go' } } });
  attached.receive({ event: { type: 'control_request', request_id: 'esc', request: { subtype: 'interrupt' } } });
  attached.receive({ event: { type: 'user', uuid: '88888888-8888-4888-8888-888888888888', message: { content: 'next' } } });
  for (let i = 0; i < 10; i++) await tick();
  assert.deepEqual(calls, ['submit go', 'interrupt'], 'the stop is answered while the turn is held back');
  take();
  for (let i = 0; i < 10; i++) await tick();
  assert.deepEqual(calls, ['submit go', 'interrupt', 'submit next'], 'one stop, and the turn sent after it goes on');
});

test('a stop the door answers as failed goes once, also with a turn the door still holds back: its client was told to stop again', async () => {
  const hub = hubOn();
  let take;
  const taking = new Promise((resolve) => (take = resolve));
  const calls = [];
  const attached = hub.join(client(), {
    submit: async (text) => {
      calls.push(`submit ${text}`);
      if (text === 'go') await taking;
    },
    interrupt: async () => {
      calls.push('interrupt');
      throw new Error('agentrun: stop it again');
    },
  });
  await tick();
  attached.receive({ event: { type: 'user', uuid: '99999999-9999-4999-8999-999999999999', message: { content: 'go' } } });
  attached.receive({ event: { type: 'control_request', request_id: 'esc', request: { subtype: 'interrupt' } } });
  attached.receive({ event: { type: 'user', uuid: '88888888-8888-4888-8888-888888888888', message: { content: 'next' } } });
  for (let i = 0; i < 10; i++) await tick();
  take();
  for (let i = 0; i < 10; i++) await tick();
  assert.deepEqual(calls, ['submit go', 'interrupt', 'submit next']);
});

test('a stop sent while the door holds a turn back is not sent again when the door refuses that turn: the turn running then may be another client\'s', async () => {
  const hub = hubOn();
  let refuse;
  const refused = new Promise((resolve) => (refuse = resolve));
  const calls = [];
  const alice = hub.join(client(), {
    submit: async (text) => {
      calls.push(`alice submit ${text}`);
      await refused;
      throw new Error('agentrun: the run is winding down a stop: send it again');
    },
    interrupt: async () => void calls.push('alice interrupt'),
  });
  const bob = hub.join(client(), {
    submit: async (text) => void calls.push(`bob submit ${text}`),
    interrupt: async () => void calls.push('bob interrupt'),
  });
  await tick();
  alice.receive({ event: { type: 'user', uuid: '66666666-6666-4666-8666-666666666666', message: { content: 'go' } } });
  await tick();
  alice.receive({ event: { type: 'control_request', request_id: 'esc', request: { subtype: 'interrupt' } } });
  await tick();
  bob.receive({ event: { type: 'user', uuid: '55555555-5555-4555-8555-555555555555', message: { content: 'mine' } } });
  await tick();
  refuse();
  for (let i = 0; i < 10; i++) await tick();
  assert.deepEqual(calls, ['alice submit go', 'alice interrupt', 'bob submit mine'], 'one stop, at once: none after the refusal, so Bob\'s turn runs on');
});

test('a stop sent while the door holds a turn back still goes again when the door fails the turn unsure: it may have reached the run', async () => {
  const hub = hubOn();
  let fail;
  const failed = new Promise((resolve) => (fail = resolve));
  const calls = [];
  const attached = hub.join(client(), {
    submit: async (text) => {
      calls.push(`submit ${text}`);
      await failed;
      throw Object.assign(new Error('agentrun: the server failed on the message, which may still have reached the run'), { mayHaveReached: true });
    },
    interrupt: async () => void calls.push('interrupt'),
  });
  await tick();
  attached.receive({ event: { type: 'user', uuid: '44444444-4444-4444-8444-444444444444', message: { content: 'go' } } });
  await tick();
  attached.receive({ event: { type: 'control_request', request_id: 'esc', request: { subtype: 'interrupt' } } });
  await tick();
  fail();
  for (let i = 0; i < 10; i++) await tick();
  assert.deepEqual(calls, ['submit go', 'interrupt', 'interrupt'], 'stopped at once, then again: the turn may be running');
});

test('a stop with a bad ack is dropped whole: it stops nothing, not even the turn held back before it', async () => {
  const hub = hubOn();
  let take;
  const held = new Promise((resolve) => (take = resolve));
  const calls = [];
  const attached = hub.join(client(), {
    submit: async (text) => (calls.push(`submit ${text}`), await held),
    interrupt: async () => void calls.push('interrupt'),
  });
  await tick();
  attached.receive({ event: { type: 'user', uuid: '77777777-7777-4777-8777-777777777778', message: { content: 'go' } } });
  attached.receive({ event: { type: 'control_request', request_id: 'esc', request: { subtype: 'interrupt' } }, ack: 'not an id!' });
  take();
  for (let i = 0; i < 5; i++) await tick();
  assert.deepEqual(calls, ['submit go']);
});

test('a turn sent right after a stop waits for the stop to end before it reaches the door', async () => {
  const hub = hubOn();
  let stopped;
  const stopping = new Promise((resolve) => (stopped = resolve));
  const calls = [];
  const attached = hub.join(client(), {
    submit: async (text) => void calls.push(`submit ${text}`),
    interrupt: async () => {
      calls.push('interrupt');
      await stopping;
      calls.push('stopped');
    },
  });
  await tick();
  attached.receive({ event: { type: 'control_request', request_id: 'esc', request: { subtype: 'interrupt' } } });
  attached.receive({ event: { type: 'user', uuid: '88888888-8888-4888-8888-888888888888', message: { content: 'next' } } });
  for (let i = 0; i < 5; i++) await tick();
  assert.deepEqual(calls, ['interrupt'], 'held while the stop winds down');
  stopped();
  for (let i = 0; i < 5; i++) await tick();
  assert.deepEqual(calls, ['interrupt', 'stopped', 'submit next']);
});

test('a turn that ended with no result sent gets one for its clients; a turn that sent one, or none at all, gets nothing more', async () => {
  const hub = hubOn();
  const one = client();
  hub.join(one, door());
  await tick();
  hub.turnEnded();
  assert.equal(one.frames.length, 1, 'no turn yet');
  hub.message({ type: 'assistant', uuid: 'a', session_id: 's', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'working' }] } });
  hub.turnEnded();
  const result = one.frames.at(-1).message;
  assert.deepEqual([result.type, result.subtype, result.is_error, result.total_cost_usd, result.session_id, result.errors], ['result', 'error_during_execution', true, 0, 's', []]);
  hub.turnEnded();
  hub.message({ type: 'result', subtype: 'success', uuid: 'r', session_id: 's' });
  hub.turnEnded();
  assert.deepEqual(one.frames.slice(1).map((f) => f.message.type), ['assistant', 'result', 'result']);
  // A turn that started and failed before its first message (its login refused, say) ends for clients too.
  hub.turnStarted();
  hub.turnEnded();
  hub.turnEnded();
  assert.deepEqual(one.frames.slice(1).map((f) => f.live ?? f.message.subtype ?? f.message.type), ['assistant', 'error_during_execution', 'success', STARTS, 'error_during_execution']);
});

test('a client joining as the next turn starts, before its first message, reads it as running', async () => {
  const hub = hubOn({ open: () => true });
  hub.message({ type: 'result', subtype: 'success', uuid: 'r', session_id: 's' });
  const before = client();
  hub.join(before, door());
  await tick();
  assert.equal(before.frames[0].open, false, 'the last turn sent its result');
  hub.turnStarted();
  const after = client();
  hub.join(after, door());
  await tick();
  assert.equal(after.frames[0].open, true);
});

test('a refusal reaches the client whole, for the host to redact; a frame that is not an object is dropped', async () => {
  const words = `agentrun: ${'a long refusal '.repeat(40)}`;
  const one = client();
  const attached = hubOn().join(one, door({ refuse: new Error(words) }));
  await tick();
  for (const bad of [null, [], 'text', 7]) attached.receive(bad);
  attached.receive({ event: { type: 'user', uuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', message: { content: 'hi' } }, ack: 'w1' });
  for (let i = 0; i < 5; i++) await tick();
  assert.deepEqual(one.frames.slice(1), [{ ack: 'w1', error: { message: words } }]);
});

test('a closed client is sent nothing more, and its late answers go nowhere', async () => {
  const hub = hubOn();
  const one = client();
  const attached = hub.join(one, door());
  attached.close();
  await tick();
  hub.message({ type: 'assistant', uuid: 'later', message: { content: [] } });
  attached.receive({ event: { type: 'user', uuid: 'z', message: { content: 'hi' } }, ack: 'a9' });
  await tick();
  assert.deepEqual(one.frames, []);
  assert.equal(hub.size, 0);
});

// The session: a client's turn is the host's message, sent to the session under the client's id; the turn's messages
// reach every client, and a client that joins later reads the turn from the journal, its user message under that id.
test('a session made with attach: the client\'s turn runs under its id, and a later client reads it from the journal', async (t) => {
  const provider = await fakeAnthropic({ reply: () => ({ text: 'ok' }) });
  t.after(() => provider.close());
  const adapter = claudeAgentAdapter({
    model: 'claude-test',
    provider: { origin: provider.url, credential: () => 'provider-secret' },
    price: () => 0,
    sessionsDir: mkdtempSync(join(ROOT, 's-')),
    standIn: { command: process.execPath },
    attach: true,
    sdk: fakeSdk({ remoteModel: true, mirrorLagMs: 10 }),
  });
  const spec = { key: 'step:attach', label: 'chat', system: [], tools: [], context: 'fresh' };
  const store = memorySessionStore();
  const models = { beforeRequest: async () => {}, afterRequest: async () => {} };
  const session = await adapter.open(spec, { store, writer: await store.open(spec.key), models, signal: new AbortController().signal, onEvent: () => {} });
  t.after(() => session.close());
  assert.equal(typeof session.attach, 'function');

  // The host's door: a client's turn is the run's next message, sent to the session under the client's id.
  const host = { submit: (text, id) => session.send(text, { id }), interrupt: () => session.interrupt() };
  const first = client();
  const attached = session.attach(first, host);
  await tick();
  assert.deepEqual(first.frames, [{ history: [], open: false, again: true }]);
  /** Whether a turn runs for the clients, and whether they have the last one's end. */
  const reads = () => [session.turning, session.ending];
  assert.deepEqual(reads(), [false, false], 'no turn yet');

  const uuid = '5e0bc1f2-8d0a-4c55-9a39-2f4b54b0a002';
  attached.receive({ event: { type: 'user', uuid, message: { role: 'user', content: 'hello' } }, ack: 'k1' });
  for (let i = 0; i < 100 && !first.frames.some((f) => f.ack); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  const ended = session.turnEnd();
  for (let i = 0; i < 1000 && !first.frames.some((f) => f.message?.type === 'result'); i++) await new Promise((resolve) => setTimeout(resolve, 1));
  assert.deepEqual(reads(), [false, true], 'its end is sent');
  assert.equal((await ended).status, 'completed');
  assert.deepEqual(reads(), [false, true], 'and the session is done with it: over for them all the same, until the next begins');
  const live = first.frames.slice(1);
  assert.deepEqual(live.slice(0, 2), [{ live: STARTS }, { ack: 'k1' }]);
  const shown = live.slice(2).map((f) => f.message);
  assert.deepEqual(shown[0], { type: 'user', message: { role: 'user', content: 'hello' }, parent_tool_use_id: null, uuid, session_id: shown[0].session_id }, 'the turn\'s user message, under the client\'s id');
  assert.ok(shown.some((m) => m.type === 'assistant'));
  assert.equal(shown.at(-1).type, 'result');
  assert.ok(shown.every((m) => m.type !== 'system' && m.type !== 'stream_event'));

  const later = client();
  session.attach(later, host);
  for (let i = 0; i < 50 && !later.frames.length; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  const [{ history }] = later.frames;
  assert.deepEqual(history.map((m) => m.type), ['user', 'assistant']);
  assert.equal(history[0].uuid, uuid, 'read from the journal under the same id');
  await session.send('again', { id: '5e0bc1f2-8d0a-4c55-9a39-2f4b54b0a003' });
  assert.deepEqual(reads(), [true, false], 'the next turn runs');
  assert.equal((await session.turnEnd()).status, 'completed');
});

test('the runner\'s own text sent as a turn between turns is a notice to a client, live and read from the journal, the same id sent again too', async (t) => {
  const provider = await fakeAnthropic({ reply: () => ({ text: 'ok' }) });
  t.after(() => provider.close());
  const adapter = claudeAgentAdapter({ model: 'claude-test', provider: { origin: provider.url, credential: () => 'k' }, price: () => 0, sessionsDir: mkdtempSync(join(ROOT, 's-')), standIn: { command: process.execPath }, attach: true, sdk: fakeSdk({ remoteModel: true, mirrorLagMs: 10 }) });
  const spec = { key: 'step:notice', label: 'chat', system: [], tools: [], context: 'fresh' };
  const store = memorySessionStore();
  const session = await adapter.open(spec, { store, writer: await store.open(spec.key), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: () => {} });
  t.after(() => session.close());
  const live = client();
  session.attach(live, door());
  await tick();
  for (const [text, id] of [['typed', 'client-id'], ['Background process 1 ended.', 'agentrun:background-ended:1@10'], ['Continue.', 'agentrun:continue'], ['Continue.', 'agentrun:continue']]) {
    await session.send(text, { id });
    assert.equal((await session.turnEnd()).status, 'completed');
  }
  const words = (frames) => frames.filter((m) => m?.type === 'user' || m?.type === 'system').map((m) => [m.type, m.subtype ?? '', m.content ?? m.message.content]);
  const expected = [['user', '', 'typed'], ['system', 'informational', 'Background process 1 ended.'], ['system', 'informational', 'Continue.'], ['system', 'informational', 'Continue.']];
  assert.deepEqual(words(live.frames.map((f) => f.message)), expected);
  const later = client();
  session.attach(later, door());
  for (let i = 0; i < 50 && !later.frames.length; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(words(later.frames[0].history), expected);
});

test('a turn a client stops mid-call ends for it in a result, as the CLI ends one', async (t) => {
  const provider = await fakeAnthropic({ reply: () => ({ text: 'ok' }) });
  t.after(() => provider.close());
  let started;
  let finish;
  const calling = new Promise((resolve) => (started = resolve));
  const tool = { name: 'wait', description: 'Waits.', inputSchema: { type: 'object' }, async call() { started(); return new Promise((resolve) => (finish = resolve)); } };
  const adapter = claudeAgentAdapter({
    model: 'claude-test',
    provider: { origin: provider.url, credential: () => 'provider-secret' },
    price: () => 0,
    sessionsDir: mkdtempSync(join(ROOT, 's-')),
    standIn: { command: process.execPath },
    attach: true,
    sdk: fakeSdk({ script: ['call wait {}'], endOnAbort: true }),
  });
  const spec = { key: 'step:stop', label: 'chat', system: [], tools: [tool], context: 'fresh' };
  const store = memorySessionStore();
  const session = await adapter.open(spec, { store, writer: await store.open(spec.key), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: () => {} });
  t.after(async () => {
    finish?.({ text: 'done' });
    await session.close();
  });
  const host = { submit: (text, id) => session.send(text, { id }), interrupt: () => session.interrupt() };
  const one = client();
  const attached = session.attach(one, host);
  await tick();
  attached.receive({ event: { type: 'user', uuid: '88888888-8888-4888-8888-888888888888', message: { content: 'wait' } } });
  await calling;
  attached.receive({ event: { type: 'control_request', request_id: 'esc', request: { subtype: 'interrupt' } } });
  for (let i = 0; i < 200 && !one.frames.some((f) => f.message?.type === 'result'); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  const result = one.frames.find((f) => f.message?.type === 'result')?.message;
  assert.equal(result?.subtype, 'error_during_execution');
  assert.equal(result.is_error, true);
  assert.equal(result.total_cost_usd, 0);
  assert.deepEqual(result.errors, [], 'no host error text reaches the client');

  const later = client();
  session.attach(later, host);
  for (let i = 0; i < 50 && !later.frames.length; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(later.frames[0].open, false, 'a turn the stop left open is not running');
});

test('a session made without attach offers none, and keeps its own ids', async (t) => {
  const provider = await fakeAnthropic({ reply: () => ({ text: 'ok' }) });
  t.after(() => provider.close());
  const adapter = claudeAgentAdapter({ model: 'claude-test', provider: { origin: provider.url, credential: () => 'k' }, price: () => 0, sessionsDir: mkdtempSync(join(ROOT, 's-')), standIn: { command: process.execPath }, sdk: fakeSdk({ remoteModel: true }) });
  const spec = { key: 'step:plain', label: 'chat', system: [], tools: [], context: 'fresh' };
  const store = memorySessionStore();
  const session = await adapter.open(spec, { store, writer: await store.open(spec.key), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: () => {} });
  t.after(() => session.close());
  assert.equal(session.attach, undefined);
  await session.send('hi', { id: 'client-id' });
  await session.turnEnd();
  const { foldSession } = await import('@parcha/agentrun-kernel/kernel');
  assert.notEqual(foldSession(spec.key, await store.read(spec.key)).submissions[0].id, 'client-id');
});

test('the runner\'s own messages (a background process\'s end, its nudge, a recovery that carries no prompt) are a notice to a client, live and in the history, never a prompt the person typed', async () => {
  const wake = 'agentrun:background-ended:1';
  const words = 'Background process 1 ended: exited with code 1.';
  const lines = [
    { type: 'user', uuid: uuidFrom('typed'), sessionId: 's', message: { role: 'user', content: 'run the suite' } },
    { type: 'user', uuid: uuidFrom(wake), sessionId: 's', message: { role: 'user', content: words } },
    { type: 'attachment', uuid: 'a1', sessionId: 's', attachment: { type: 'queued_command', prompt: 'Continue.', source_uuid: uuidFrom('agentrun:continue') } },
  ];
  const ids = submissionsByUuid(['typed', wake, 'agentrun:continue']);
  const hub = hubOn({ history: async () => ({ lines, submissionOf: (uuid) => ids.get(uuid) }) });
  const live = client();
  hub.join(live, door());
  await tick();
  const notice = (content, uuid) => ({ type: 'system', subtype: 'informational', level: 'info', content, uuid, session_id: 's' });
  assert.deepEqual(live.frames[0].history, [
    { type: 'user', message: { role: 'user', content: 'run the suite' }, uuid: uuidFrom('typed'), session_id: 's', parent_tool_use_id: null },
    notice(words, uuidFrom(wake)),
    notice('Continue.', uuidFrom('agentrun:continue')),
  ]);
  // Live, as the harness sends them: under the runner's submission id, or none at all for a recovery with no prompt.
  hub.message({ type: 'user', message: { role: 'user', content: words }, parent_tool_use_id: null, uuid: 'u1', session_id: 's' }, wake);
  hub.message({ type: 'user', message: { role: 'user', content: 'Continue.' }, parent_tool_use_id: null, uuid: 'u2', session_id: 's' }, 'note:');
  hub.message({ type: 'user', message: { role: 'user', content: 'a person typed this' }, parent_tool_use_id: null, uuid: 'u3', session_id: 's' }, 'host-id');
  // A person's words go in under these two ids of the runner's as well.
  for (const [uuid, id] of [['u4', 'agentrun:input'], ['u5', 'agentrun:command:7']]) hub.message({ type: 'user', message: { role: 'user', content: 'typed too' }, parent_tool_use_id: null, uuid, session_id: 's' }, id);
  assert.deepEqual(live.frames.slice(1).map((f) => f.message), [
    notice(words, 'u1'),
    notice('Continue.', 'u2'),
    { type: 'user', message: { role: 'user', content: 'a person typed this' }, parent_tool_use_id: null, uuid: 'u3', session_id: 's' },
    ...['u4', 'u5'].map((uuid) => ({ type: 'user', message: { role: 'user', content: 'typed too' }, parent_tool_use_id: null, uuid, session_id: 's' })),
  ]);
});

test('the terminal is sent the run\'s background commands after the history at every attach (an empty list too), and each change as a list that replaces the last; stopping one by id is refused in words', async () => {
  const tasks = (list) => ({ message: { type: 'system', subtype: 'background_tasks_changed', tasks: list.map(([task_id, description]) => ({ task_id, task_type: 'local_bash', description })) } });
  const hub = hubOn();
  const none = client(true);
  hub.join(none, door());
  await tick();
  assert.deepEqual(none.frames.map((f) => (f.history ? 'history' : f.message.subtype)), ['history', 'background_tasks_changed']);
  assert.deepEqual(none.frames[1], tasks([]));
  hub.background([{ task_id: '1', description: 'bash suite.sh' }]);
  assert.deepEqual(none.frames[2], tasks([['1', 'bash suite.sh']]));
  hub.background([]);
  assert.deepEqual(none.frames[3], tasks([]));
  hub.background([{ task_id: '2', description: 'make' }]);
  const later = client(true);
  const attached = hub.join(later, door());
  await tick();
  assert.deepEqual(later.frames.map((f) => (f.history ? 'history' : f.message.subtype)), ['history', 'background_tasks_changed']);
  assert.deepEqual(later.frames[1], tasks([['2', 'make']]));
  attached.receive({ ack: 'a1', event: { type: 'control_request', request_id: 'r1', request: { subtype: 'stop_task', task_id: '2' } } });
  await tick();
  assert.deepEqual(later.frames.at(-2), { message: { type: 'control_response', response: { subtype: 'error', request_id: 'r1', error: 'agentrun: ask the agent to stop it' } } });
});

test('with a door that stops one command, stop_task gives it the run\'s number for it and answers once it has; a rejection comes back in its words; an id that is no number never reaches the door', async () => {
  const hub = hubOn();
  const one = client();
  const asked = [];
  let ended;
  const attached = hub.join(one, { ...door(), stopTask: (id) => (asked.push(id), id === '2' ? new Promise((resolve) => (ended = resolve)) : Promise.reject(new Error('agentrun: that background command had ended already'))) });
  await tick();
  const stop = (request_id, task_id) => asks(attached, request_id, { subtype: 'stop_task', task_id });
  const answers = () => one.frames.map((f) => f.message?.response).filter(Boolean);
  stop('r1', '2');
  await tick();
  assert.deepEqual([asked, answers()], [['2'], []], 'not answered before the command has ended');
  ended();
  await tick();
  assert.deepEqual(answers(), [{ subtype: 'success', request_id: 'r1' }]);
  stop('r2', '3');
  await tick();
  assert.deepEqual(answers().at(-1), refused('r2', 'agentrun: that background command had ended already'));
  for (const [n, id] of ['a1f3c9', '-1', '01', '1 ', 1, undefined].entries()) {
    stop(`bad-${n}`, id);
    await tick();
    assert.deepEqual(answers().at(-1), refused(`bad-${n}`, 'agentrun: this run has no such background command'), String(id));
  }
  assert.deepEqual(asked, ['2', '3']);
});

const COMPACT_WORDS = 'agentrun: the run shortens its conversation by itself when it gets long, so /compact does nothing here. Nothing was sent';
const MCP_WORDS = 'agentrun: the run\'s tools are set on its agent, so /mcp does nothing here. Nothing was sent';
const AGENTS_WORDS = 'agentrun: /agents does nothing here. Nothing was sent';
const turnOf = (content, ack, uuid) => ({ event: { type: 'user', uuid, message: { role: 'user', content } }, ack });
const turnId = (n) => `3f0b7c1e-5d2a-4c55-9a39-2f4b54b0b00${n}`;

test('/compact, /mcp and /agents never reach the door: each is answered in words, in the order sent', async () => {
  const hub = hubOn();
  const one = client();
  const open = door();
  const attached = hub.join(one, open);
  await tick();
  const sent = [['/compact', COMPACT_WORDS], ['/compact keep the plan', COMPACT_WORDS], [' /mcp ', MCP_WORDS], ['/agents', AGENTS_WORDS], [[{ type: 'text', text: '/compact\n' }], COMPACT_WORDS]];
  sent.forEach(([content], n) => attached.receive(turnOf(content, `a${n}`, turnId(n))));
  await tick();
  assert.deepEqual(open.calls, [], 'the door is handed none');
  assert.deepEqual(one.frames.slice(1), sent.map(([, message], n) => ({ ack: `a${n}`, error: { message } })));
  // No id is taken: an ordinary message under a refused one's id keeps it.
  attached.receive(turnOf('go on', 'b0', turnId(0)));
  await tick();
  assert.deepEqual(open.calls, [['submit', 'go on', turnId(0)]]);
});

test('a message that only looks like /compact, /mcp or /agents reaches the door unchanged, under the client\'s own id', async () => {
  const hub = hubOn();
  const one = client();
  const open = door();
  const attached = hub.join(one, open);
  await tick();
  const sent = ['/mcp/server.ts is broken', '/agents are listed where?', '/compacted', 'please run /compact', '/compact\nand then run the tests', '/compact keep the plan\nand then run the tests', '/mcp list'];
  sent.forEach((text, n) => attached.receive(turnOf(text, `a${n}`, turnId(n))));
  await tick();
  assert.deepEqual(open.calls, sent.map((text, n) => ['submit', text, turnId(n)]));
  assert.deepEqual(one.frames.slice(1), sent.map((_, n) => ({ ack: `a${n}` })));
});

// The picture's row is the way every refused message goes: a command's is held to the same.
for (const [name, content, message] of [
  ['a picture', [{ type: 'image', source: {} }], CLAUDE_ATTACH_TEXT_ONLY],
  ['/compact', '/compact', COMPACT_WORDS],
  ['/mcp', '/mcp', MCP_WORDS],
  ['/agents', '/agents', AGENTS_WORDS],
]) {
  test(`${name} refused between two messages leaves both in their order, and an Esc right after it is one stop, never a second`, async () => {
    const hub = hubOn();
    const one = client();
    const open = door();
    const attached = hub.join(one, open);
    await tick();
    attached.receive(turnOf('first', 'a0', turnId(0)));
    attached.receive(turnOf(content, 'a1', turnId(1)));
    attached.receive(turnOf('second', 'a2', turnId(2)));
    await tick();
    assert.deepEqual(open.calls, [['submit', 'first', turnId(0)], ['submit', 'second', turnId(2)]]);
    assert.deepEqual(one.frames.slice(1), [{ ack: 'a0' }, { ack: 'a1', error: { message } }, { ack: 'a2' }]);

    // Esc goes at once, as ever. The second stop is for a turn of this client's the door took since: a refused one is none.
    open.calls.length = 0;
    attached.receive(turnOf(content, 'a3', turnId(3)));
    attached.receive({ event: { type: 'control_request', request_id: 'r1', request: { subtype: 'interrupt' } } });
    await tick();
    assert.deepEqual(open.calls, [['interrupt']]);
  });
}

// The CLI names a message it takes by `command_lifecycle`, and stamps its own ids on a turn's first answer alone: the hub
// names a client's message on the next answer, under the id the client gave it, so its TUI draws it there.
const PROGRAM = 'a uuid of the program\'s';
const asked = (submission) => ({ type: 'user', message: { role: 'user', content: 'words' }, parent_tool_use_id: null, uuid: uuidFrom(submission), session_id: 's' });
const send = (hub, submission, carried = [submission]) => hub.message(asked(submission), submission, carried);
const lifecycle = (hub, state, submission) => hub.message({ type: 'command_lifecycle', state, command_uuid: uuidFrom(submission), uuid: `l-${state}-${submission}`, session_id: 's' });
const answer = (hub, uuid, parent = null) => hub.message({ type: 'assistant', uuid, parent_tool_use_id: parent, session_id: 's', message: { role: 'assistant', content: [{ type: 'text', text: uuid }] }, user_message_uuid: PROGRAM, user_message_uuids: [PROGRAM] });
const answers = (one) => one.frames.slice(1).map((f) => f.message).filter((m) => m?.type === 'assistant').map((m) => [m.uuid, m.user_message_uuid, m.user_message_uuids]);
const unnamed = (uuid) => [uuid, undefined, undefined];
const [A, B, C, D] = [1, 2, 3, 4].map((n) => `0d6a9a4e-1c1b-4c55-9a39-2f4b54b0b00${n}`);
async function joined() {
  const hub = hubOn();
  const one = client();
  hub.join(one, door());
  await tick();
  return { hub, one };
}

test('clients are told once that a turn begins, whoever began it: at the drive\'s start, as the CLI takes a message after an end, or as an answer starts by itself; one that joins a running turn is told after the history', async () => {
  const { hub, one } = await joined();
  const frames = (of, from = 1) => of.frames.slice(from).map((f) => f.live ?? f.message.type);
  const ends = () => hub.message({ type: 'result', subtype: 'success', uuid: 'r', session_id: 's' });
  const says = () => hub.message({ type: 'assistant', uuid: 'a', session_id: 's', parent_tool_use_id: null, message: { id: 'm', content: [{ type: 'text', text: 'said' }] } });
  assert.equal(hub.rested, false, 'nothing has ended');
  hub.turnStarted();
  send(hub, A);
  lifecycle(hub, 'started', A);
  hub.message(begins('m'));
  says();
  assert.deepEqual(frames(one), [STARTS, 'user', 'assistant'], 'once, before the message');
  const late = client();
  hub.join(late, door());
  await tick();
  assert.deepEqual(late.frames.at(-1), { live: STARTS }, 'the last of what a client that joins is sent');
  // A message the CLI holds since before the end is the next turn, begun as it takes it.
  send(hub, B);
  ends();
  assert.equal(hub.rested, true, 'over for the clients');
  const between = client();
  hub.join(between, door());
  await tick();
  assert.ok(between.frames.every((f) => !f.live), 'none runs');
  lifecycle(hub, 'started', B);
  assert.equal(hub.rested, false);
  assert.deepEqual(frames(one, 4), ['user', 'result', STARTS]);
  says();
  ends();
  // The CLI goes on by itself, on a helper's answer.
  hub.message(begins('m-3'));
  hub.message(begins('m-4'));
  assert.deepEqual(frames(one, 7), ['assistant', 'result', STARTS]);
  ends();
  // Only its helpers work: the main conversation rests, and no terminal is shown at work.
  hub.turnGoesOn();
  assert.equal(hub.rested, false, 'a message that comes now is this turn\'s');
  hub.turnEnded();
  assert.deepEqual(frames(one, 10), ['result', 'result']);
});

test('a turn the runner starts itself (a wake, "Continue.") is told as begun once too: the notice its prompt is drawn as takes nothing back', async () => {
  const { hub, one } = await joined();
  hub.turnStarted();
  hub.message({ type: 'user', uuid: 'p', session_id: 's', parent_tool_use_id: null, message: { role: 'user', content: 'Continue.' } }, 'note:');
  const late = client();
  hub.join(late, door());
  await tick();
  assert.deepEqual(late.frames.at(-1), { live: STARTS }, 'one that joins before the first words sees the turn at work');
  hub.message(begins('m'));
  assert.deepEqual(one.frames.slice(1).map((f) => f.live ?? f.message.type), [STARTS, 'system']);
  assert.equal(late.frames.filter((f) => f.live).length, 1);
});

test('a message taken in the middle of a turn is named by the next answer alone, under the client\'s id', async () => {
  const { hub, one } = await joined();
  send(hub, A);
  lifecycle(hub, 'started', A);
  answer(hub, 'a1');
  send(hub, B);
  lifecycle(hub, 'queued', B);
  answer(hub, 'a2');
  lifecycle(hub, 'started', B);
  answer(hub, 'a3');
  answer(hub, 'a4');
  assert.deepEqual(answers(one), [['a1', A, [A]], unnamed('a2'), ['a3', B, [B]], unnamed('a4')]);
  hub.message({ type: 'result', subtype: 'success', uuid: 'r', session_id: 's' });
  const sent = one.frames.length;
  lifecycle(hub, 'started', C);
  lifecycle(hub, 'completed', B);
  hub.turnEnded();
  assert.equal(one.frames.length, sent, 'no lifecycle frame reaches a client, and none opens a turn again');
  assert.ok(one.frames.slice(1).every((f) => f.message?.type !== 'command_lifecycle'));
});

test('two messages taken before one answer are both named, in order; so is each submission one message carries', async () => {
  const { hub, one } = await joined();
  send(hub, A);
  send(hub, B);
  lifecycle(hub, 'started', A);
  lifecycle(hub, 'started', B);
  answer(hub, 'a1');
  send(hub, C, [C, D]);
  lifecycle(hub, 'started', C);
  answer(hub, 'a2');
  // A console's id is no UUID: the message is known by its own uuid, and by the client's submission it also carries.
  send(hub, 'console-1', ['console-1', A]);
  lifecycle(hub, 'started', 'console-1');
  answer(hub, 'a3');
  assert.deepEqual(answers(one), [['a1', B, [A, B]], ['a2', D, [C, D]], ['a3', A, [uuidFrom('console-1'), A]]]);
});

test('a cancelled message and the runner\'s own are named nowhere', async () => {
  const { hub, one } = await joined();
  send(hub, A);
  lifecycle(hub, 'cancelled', A);
  lifecycle(hub, 'started', A);
  for (const own of ['note:', 'agentrun:continue']) {
    send(hub, own, []);
    lifecycle(hub, 'started', own);
  }
  answer(hub, 'a1');
  assert.deepEqual(answers(one), [unnamed('a1')]);
});

test('the pinned CLI\'s recorded output: its first answer names the client\'s id, never the program\'s', async () => {
  const { hub, one } = await joined();
  const sent = SDK.find((m) => m.type === 'command_lifecycle').command_uuid;
  hub.message({ ...asked(A), uuid: sent }, A, [A]);
  for (const message of SDK) hub.message(message);
  const got = answers(one).map(([, ...names]) => names);
  assert.deepEqual(got, [[A, [A]], [undefined, undefined], [undefined, undefined]]);
});

test('a sub-agent\'s message before the answer takes no name away', async () => {
  const { hub, one } = await joined();
  send(hub, A);
  lifecycle(hub, 'started', A);
  answer(hub, 'sub', 'toolu_agent');
  answer(hub, 'a1');
  assert.deepEqual(answers(one), [['a1', A, [A]]]);
});

const INTERRUPTED = '[Request interrupted by user for tool use]';
const CALL = { callId: 'toolu_stopped_1', tool: 'bash', args: { command: 'sleep 10' } };
const ASKED = [
  { type: 'assistant', uuid: 'a-ask', sessionId: 's', message: { role: 'assistant', content: [{ type: 'tool_use', id: CALL.callId, name: 'mcp__hands__bash', input: CALL.args }] } },
];

test('a stopped call result line is handed to the terminal as interrupted, leaving the transcript line unchanged', () => {
  for (const text of [STOPPED_CALL, STOPPED_BEGUN_CALL, `${STOPPED_BEGUN_CALL}\nIts own calls: mail completed`]) {
    const line = resultLine(ASKED, CALL, { text, isError: true });
    const before = structuredClone(line);
    const shown = lineMessage(line, () => undefined);
    assert.deepEqual(shown.message.content, [{ tool_use_id: CALL.callId, type: 'tool_result', content: INTERRUPTED, is_error: true }]);
    assert.deepEqual(shown.tool_result_meta, [{ id: CALL.callId, non_execution_kind: 'cancelled' }]);
    assert.deepEqual(line, before, 'the transcript line itself still holds the model words');
  }
});

test('other tool errors and texts that only contain the stop words are handed on unchanged, with no cancel mark', () => {
  for (const text of [
    CLAUDE_ATTACH_NOT_OFFERED,
    'exit code 1: command failed',
    `before ${STOPPED_CALL} after`,
    `${STOPPED_BEGUN_CALL} (more detail)`,
  ]) {
    const line = resultLine(ASKED, CALL, { text, isError: true });
    const shown = lineMessage(line, () => undefined);
    assert.deepEqual(shown.message.content, [{ tool_use_id: CALL.callId, type: 'tool_result', content: [{ type: 'text', text }], is_error: true }]);
    assert.equal(shown.tool_result_meta, undefined);
  }
});

test('a client joining a hub whose history holds a stopped call receives it in the interrupted form', async () => {
  const stopped = resultLine(ASKED, CALL, { text: STOPPED_BEGUN_CALL, isError: true });
  const hub = hubOn({ history: async () => ({ lines: [...ASKED, stopped], submissionOf: () => undefined }) });
  const one = client();
  hub.join(one, door());
  await tick();
  assert.equal(one.frames.length, 1);
  const result = one.frames[0].history.at(-1);
  assert.deepEqual(result.message.content, [{ tool_use_id: CALL.callId, type: 'tool_result', content: INTERRUPTED, is_error: true }]);
  assert.deepEqual(result.tool_result_meta, [{ id: CALL.callId, non_execution_kind: 'cancelled' }]);
});

test("one transcript with a message sent beside a host's note and a call that was stopped: each is shown as its own change says", () => {
  const note = '<system-reminder>AgentRun server note: your computer was replaced.</system-reminder>';
  const said = { type: 'user', uuid: '0190a000-0000-7000-8000-000000000001', sessionId: 's', message: { role: 'user', content: [{ type: 'text', text: note }, { type: 'text', text: 'Run it.' }] } };
  const stopped = resultLine(ASKED, CALL, { text: STOPPED_CALL, isError: true });
  const shown = [said, ...ASKED, stopped].map((line) => lineMessage(line, () => undefined));
  assert.equal(shown[0].message.content, 'Run it.');
  assert.equal(shown[0].tool_result_meta, undefined);
  assert.equal(shown.at(-1).message.content[0].content, INTERRUPTED);
  assert.deepEqual(shown.at(-1).tool_result_meta, [{ id: CALL.callId, non_execution_kind: 'cancelled' }]);
});

const stoppedLines = [STOPPED_BEGUN_CALL, STOPPED_CALL].map((text, i) =>
  resultLine(ASKED, { ...CALL, callId: 'toolu_stopped_' + (i + 1) }, { text, isError: true }));

for (const next of [false, true]) test(`stopped answers reach both clients ${next ? 'without ending the next turn' : 'then restore rest'}`, async () => {
  const hub = hubOn();
  const clients = [client(true), client(true)];
  for (const one of clients) hub.join(one, door());
  await tick();
  hub.turnStarted();
  hub.turnEnded();
  if (next) hub.turnStarted();
  for (const one of clients) one.frames.length = 0;
  hub.callsStopped(stoppedLines);
  for (const { frames } of clients) {
    assert.deepEqual(frames.map(({ message }) => message.type), next ? ['user', 'user'] : ['user', 'user', 'result']);
    for (const [i, line] of stoppedLines.entries()) {
      const { message } = frames[i];
      const id = 'toolu_stopped_' + (i + 1);
      assert.equal(message.uuid, line.uuid);
      assert.deepEqual(message.message.content, [{ tool_use_id: id, type: 'tool_result', content: INTERRUPTED, is_error: true }]);
      assert.deepEqual(message.tool_result_meta, [{ id, non_execution_kind: 'cancelled' }]);
    }
  }
});

test('stopped answers appear once each on a later join', async () => {
  const hub = hubOn({ history: async () => ({ lines: stoppedLines, submissionOf: () => undefined }) });
  hub.turnStarted();
  hub.turnEnded();
  hub.callsStopped(stoppedLines);
  const one = client();
  hub.join(one, door());
  await tick();
  assert.equal(one.frames.length, 1);
  assert.equal(one.frames[0].open, false);
  assert.deepEqual(one.frames[0].history.map((m) => m.uuid), stoppedLines.map((line) => line.uuid));
});

test('no stopped answers send no frames', async () => {
  const hub = hubOn();
  const one = client(true);
  hub.join(one, door());
  await tick();
  hub.turnStarted();
  hub.turnEnded();
  one.frames.length = 0;
  hub.callsStopped([]);
  assert.deepEqual(one.frames, []);
});

for (const open of [false, true]) test(`stopped answers keep a fresh hub ${open ? 'running' : 'idle'}`, async () => {
  const hub = hubOn({ open: () => open });
  const one = client();
  hub.join(one, door());
  await tick();
  assert.equal(one.frames[0].open, open);
  hub.callsStopped(stoppedLines);
  assert.deepEqual(one.frames.slice(1).map(({ message }) => message.type), open ? ['user', 'user'] : ['user', 'user', 'result']);
});

const HUNKS = [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-a', '+b'] }];
/** The result line of a call, its MCP answer's `_meta` as the CLI writes it into the transcript. */
const answered = (text, meta) => ({ ...resultLine(ASKED, CALL, { text, isError: false }), toolUseResult: [{ type: 'text', text }], mcpMeta: { _meta: meta, structuredContent: { kept: 'from the terminal' } } });
const pastResult = async (line) => {
  const hub = hubOn({ history: async () => ({ lines: [...ASKED, line], submissionOf: () => undefined }) });
  const one = client();
  hub.join(one, door());
  await tick();
  return one.frames[0].history.at(-1);
};

test('a history takes an edit\'s hunks from a line\'s mcpMeta, and nothing else of it: another server\'s _meta changes nothing', async () => {
  const content = [{ type: 'text', text: 'edited' }];
  assert.deepEqual((await pastResult(answered('edited', { 'agentrun/editHunks': HUNKS, 'other/key': 'x' }))).tool_use_result, { content, _meta: { 'agentrun/editHunks': HUNKS } });
  const other = await pastResult(answered('edited', { 'other/key': 'x' }));
  assert.deepEqual(other.tool_use_result, content);
  assert.equal(other.mcpMeta, undefined);
  // A line written for a call settled from the record carries them the same way.
  const settled = await pastResult(resultLine(ASKED, CALL, { text: 'edited', isError: false, hunks: HUNKS }));
  assert.deepEqual(JSON.parse(JSON.stringify(settled.tool_use_result)), { _meta: { 'agentrun/editHunks': HUNKS } });
});

test('a history\'s bound on a result is its content\'s: hunks within their own bound stay, and go with a result too long to show', async () => {
  const hunks = [{ ...HUNKS[0], lines: Array.from({ length: 500 }, (_, i) => `+line ${i}`) }];
  assert.ok(JSON.stringify(hunks).length > 4_000, 'longer as JSON than a result may be');
  assert.deepEqual((await pastResult(answered('edited', { 'agentrun/editHunks': hunks }))).tool_use_result._meta, { 'agentrun/editHunks': hunks });
  assert.equal((await pastResult(answered('x'.repeat(4_001), { 'agentrun/editHunks': HUNKS }))).tool_use_result, undefined);
});

test('lineMessage passes a valid timestamp on for every kind of line it shows, and omits one that is missing or not a date', () => {
  const at = '2026-12-22T17:48:07.415Z';
  const fromRunner = (id) => (id === 'runner-u' || id === 'runner-q' ? 'runner:1' : undefined);
  const kinds = [
    ['user', { type: 'user', uuid: 'u-1', sessionId: 's', timestamp: at, message: { role: 'user', content: 'hello' } }],
    ['assistant', { type: 'assistant', uuid: 'a-1', sessionId: 's', timestamp: at, message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } }],
    ['tool_result', { ...resultLine(ASKED, CALL, { text: 'ok', isError: false }), timestamp: at }],
    ['queued_command', { type: 'attachment', uuid: 'att-1', sessionId: 's', timestamp: at, attachment: { type: 'queued_command', source_uuid: 'q-1', prompt: 'wait' } }],
    ['runner user notice', { type: 'user', uuid: 'runner-u', sessionId: 's', timestamp: at, message: { role: 'user', content: 'note' } }],
    ['runner queued notice', { type: 'attachment', uuid: 'att-2', sessionId: 's', timestamp: at, attachment: { type: 'queued_command', source_uuid: 'runner-q', prompt: 'note' } }],
  ];
  for (const [label, line] of kinds) {
    const shown = lineMessage(line, fromRunner);
    assert.equal(shown?.timestamp, at, label);
    for (const bad of [undefined, null, '', 'not-a-date', 1797961687415]) {
      const without = bad === undefined ? (({ timestamp: _t, ...rest }) => rest)(line) : { ...line, timestamp: bad };
      const plain = lineMessage(without, fromRunner);
      assert.equal('timestamp' in plain, false, `${label} with ${String(bad)}`);
    }
  }
});

for (const commands of [true, false]) {
  test(`stop_task awaits only the listed agent's stop, with command stops ${commands ? 'enabled' : 'disabled'}`, async () => {
    const hub = hubOn();
    const one = client();
    const asked = [], sent = [];
    const pending = Promise.withResolvers();
    hub.stopAgent = (id) => (asked.push(id), asked.length === 1 ? pending.promise : Promise.reject(new Error('agent already stopped')));
    const attached = hub.join(one, { ...door(), ...(commands ? { stopTask: async (id) => sent.push(id) } : {}) });
    await tick();
    const stop = (id) => asks(attached, id, { subtype: 'stop_task', task_id: 'a1' });
    const answers = () => one.frames.map((f) => f.message?.response).filter(Boolean);
    hub.child({ id: 'a1', state: 'running' });
    stop('first');
    await tick();
    assert.deepEqual([asked, answers()], [['a1'], []]);
    pending.resolve();
    await tick();
    assert.deepEqual(answers(), [{ subtype: 'success', request_id: 'first' }]);
    stop('again');
    await tick();
    assert.deepEqual(answers().at(-1), refused('again', 'agentrun: agent already stopped'));
    hub.child({ id: 'a1', state: 'idle' });
    stop('late');
    await tick();
    assert.deepEqual(answers().at(-1), refused('late', commands ? 'agentrun: this run has no such background command' : 'agentrun: ask the agent to stop it'));
    assert.deepEqual([asked, sent], [['a1', 'a1'], []]);
  });
}

test('turnEnded clears the list before the result and names the remaining agents once afterwards', async () => {
  const hub = hubOn();
  const clients = [client(true), client(true)];
  for (const one of clients) hub.join(one, door());
  await tick();
  hub.turnStarted();
  hub.child({ id: 'done', state: 'running' });
  hub.child({ id: 'done', state: 'idle' });
  hub.child({ id: 'a', title: 'First\nagent', state: 'running' });
  hub.child({ id: 'b', title: 'B'.repeat(90), state: 'running' });
  for (const one of clients) one.frames.length = 0;
  hub.turnEnded();
  hub.turnEnded();
  for (const one of clients) {
    assert.deepEqual(one.frames.map(({ message }) => message.subtype), ['background_tasks_changed', 'error_during_execution', 'informational']);
    assert.deepEqual(one.frames[0].message.tasks, []);
    assert.equal(one.frames[2].message.content, `These agents were stopped with the turn: "First agent", "${'B'.repeat(80)}". Ask for them to go on if you still want them.`);
  }
  const later = client(true);
  hub.join(later, door());
  await tick();
  assert.deepEqual(later.frames.at(-1).message.tasks, []);
  for (const ids of [['a'], [...'abcdefg']]) {
    hub.turnStarted();
    for (const id of ids) hub.child({ id, state: 'running' });
    hub.turnEnded();
    assert.equal(later.frames.at(-1).message.content, ids.length === 1
      ? 'The agent "a" was stopped with the turn. Ask for it to go on if you still want it.'
      : 'These agents were stopped with the turn: "a", "b", "c", "d", "e" and 2 more. Ask for them to go on if you still want them.');
  }
});

test('get_workspace_diff answers only its client and never holds up a stop', async () => {
  const hub = hubOn();
  const [one, other] = [client(), client()];
  const pending = Promise.withResolvers();
  const open = { ...door(), diff: () => pending.promise };
  const attached = hub.join(one, open);
  hub.join(other, door());
  await tick();
  asks(attached, 'd1', { subtype: 'get_workspace_diff' });
  asks(attached, 's1', { subtype: 'interrupt' });
  await tick();
  assert.deepEqual(open.calls, [['interrupt']]);
  assert.deepEqual(responses(one), [{ subtype: 'success', request_id: 's1' }]);
  const diff = { source: { kind: 'working-tree' }, hunks: [] };
  pending.resolve(diff);
  await tick();
  assert.deepEqual(responses(one)[1], { subtype: 'success', request_id: 'd1', response: { diff } });
  assert.deepEqual(responses(other), []);
});

test('get_workspace_diff tells a run with no checkout from a read that failed', async () => {
  const failed = async () => { throw new Error('failed'); };
  for (const [diff, noDiffReason] of [[undefined, 'no-repository'], [async () => undefined, 'no-repository'], [failed, 'diff-failed']]) {
    const one = client();
    const attached = hubOn().join(one, { ...door(), diff });
    await tick();
    asks(attached, 'd1', { subtype: 'get_workspace_diff' });
    await tick();
    assert.deepEqual(responses(one), [{ subtype: 'success', request_id: 'd1', response: { diff: null, noDiffReason } }]);
  }
});

test('a question the session is held on is told each client once, one that joins meanwhile too, until a turn begins; the result of the turn cut at it is no error', async () => {
  let asked = { text: 'Which colour? [Blue, Green]', asked_at: '2026-01-01T00:00:00.000Z' };
  const host = { ...door(), question: async () => asked };
  const hub = hubOn();
  const live = client();
  hub.join(live, host);
  await tick();
  assert.equal(live.frames[0].questions, true);
  const result = (uuid) => ({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['[Request interrupted by user]'], uuid, session_id: 's' });
  const ends = (one) => one.frames.filter((f) => f.message?.type === 'result').map((f) => [f.message.subtype, f.message.is_error]);
  const questions = (one) => one.frames.flatMap((f) => (f.question ? [f.question] : []));
  hub.turnStarted();
  await hub.cutAtQuestion();
  hub.message(result('r-1'));
  hub.turnEnded();
  hub.questionHeld();
  await tick();
  assert.deepEqual(questions(live), [asked]);
  const joining = client();
  hub.join(joining, host);
  await tick();
  assert.deepEqual(questions(joining), [asked]);
  assert.ok(joining.frames.findIndex((f) => f.history) < joining.frames.findIndex((f) => f.question), 'after its history');
  // The next turn: nothing is held, and its stop is an error as ever.
  hub.turnStarted();
  hub.message(result('r-2'));
  hub.turnEnded();
  const later = client();
  hub.join(later, host);
  await tick();
  assert.deepEqual(questions(later), []);
  assert.deepEqual(ends(live), [['success', false], ['error_during_execution', true]]);
});

// An answer a person stopped: the transcript does not hold it, so the history names it from the run's record (the door's).
const said = (uuid, content, type = 'user') => ({ type, uuid, sessionId: 's', message: { role: type, content } });
const modelSaid = (uuid, ...content) => said(uuid, content, 'assistant');
const textBlock = (text) => ({ type: 'text', text });
const stoppedDoor = (stopped) => ({ ...door(), stopped: async (signal) => (typeof stopped === 'function' ? stopped(signal) : stopped) });
const historyOf = async (lines, stopped, source = {}) => {
  const one = client();
  // Each line's submission: its uuid under `sub-`.
  hubOn({ history: async () => ({ lines, submissionOf: (uuid) => `sub-${uuid}` }), ...source }).join(one, stoppedDoor(stopped));
  await until(() => one.frames.length > 0);
  return one.frames[0];
};
const until = async (check) => {
  for (const end = Date.now() + 30_000; !check(); await new Promise((resolve) => setTimeout(resolve, 5))) if (Date.now() > end) throw new Error('timed out');
};

test('a history names each stopped answer under the message its turn began with, oldest first; one whose message it does not show is left out', async () => {
  const lines = [said('u1', 'one'), said('u2', 'two'), modelSaid('a2', textBlock('Done.')), said('u3', 'three')];
  const frame = await historyOf(lines, [{ submission: 'sub-u1', text: 'Half of one' }, { submission: 'sub-gone', text: 'Half of none' }, { submission: 'sub-u3', text: 'Half of three' }]);
  assert.deepEqual(frame.stopped, [{ id: 'u1', text: 'Half of one', place: 1 }, { id: 'u3', text: 'Half of three', place: 4 }], 'each with how many messages stand above it');
  assert.deepEqual(frame.history.map((m) => m.uuid).filter((id) => id === 'u1' || id === 'u3'), ['u1', 'u3'], 'as the history names them');
  assert.equal((await historyOf(lines, [])).stopped, undefined, 'none: no field');
});

test('what the turn holds whole since its last call is no part of a stopped answer; a message taken mid-turn is named beside it', async () => {
  const call = [modelSaid('a1', textBlock('I will look.'), { type: 'tool_use', id: 't1', name: 'Read', input: {} }), said('r1', [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }])];
  const steer = { type: 'attachment', sessionId: 's', uuid: 'q1', attachment: { type: 'queued_command', source_uuid: 'u9', prompt: 'and the dates' } };
  const lines = [said('u1', 'one'), ...call, modelSaid('a2', textBlock('I will look.')), said('u2', 'two'), ...call, steer, modelSaid('a3', textBlock('It is ')), said('u3', 'three')];
  const frame = await historyOf(lines, [{ submission: 'sub-u1', text: 'I will look.' }, { submission: 'sub-u2', text: 'It is half' }]);
  assert.deepEqual(frame.stopped, [{ id: 'u2', text: 'half', steered: ['u9'], place: 9 }], 'the first turn\'s was sent whole');
  assert.equal(frame.history[8].uuid, 'a3', 'right under what its turn said last');
});

test('a stopped answer counts against the history\'s size, and one too long for it is said as its size', async () => {
  const half = 'x'.repeat(CLAUDE_ATTACH_HISTORY_MAX / 2 + 100);
  const lines = [said('u0', half), said('u1', 'one'), said('u2', 'two'), said('u3', 'three')];
  const frame = await historyOf(lines, [{ submission: 'sub-u1', text: half }, { submission: 'sub-u3', text: half }]);
  assert.deepEqual([frame.history.map((m) => m.uuid), frame.truncated, frame.stopped.map(({ id, place, text }) => [id, place, text.length])], [['u1', 'u2', 'u3'], true, [['u1', 1, 66], ['u3', 3, half.length]]], 'its place in what is sent');
  const long = 'y'.repeat(CLAUDE_ATTACH_HISTORY_MAX + 1);
  const [only] = (await historyOf(lines, [{ submission: 'sub-u3', text: long }])).stopped;
  assert.match(only.text, /^\[131073 characters, not shown again here/);
});

test('a message and the stopped answer under it, too long for a history only together, are both in it, whatever came after: the message as its size, else the answer, else both', async () => {
  const size = (text) => `[${text.length} characters, not shown again here: read them in the console]`;
  const [half, long] = ['x'.repeat(CLAUDE_ATTACH_HISTORY_MAX / 2 + 100), 'y'.repeat(CLAUDE_ATTACH_HISTORY_MAX - 100)];
  const called = [modelSaid('a2', { type: 'tool_use', id: 't1', name: 'Read', input: { path: 'p'.repeat(6_000) } }), said('r2', [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }])];
  const [most, less] = ['p'.repeat(66_000), 'a'.repeat(60_000)];
  // Two that fit while nothing came after them.
  const alone = await historyOf([said('u1', 'one'), said('u2', most)], [{ submission: 'sub-u2', text: less }]);
  assert.deepEqual([alone.history[1].message.content, alone.stopped[0].text], [most, less]);
  assert.deepEqual((await historyOf([said('u1', 'one'), said('u2', most), ...called], [{ submission: 'sub-u2', text: less }])).stopped.map((one) => one.text), [less]);
  for (const [asked, text, shown] of [[half, half, [size(half), half]], ['explain', long, ['explain', size(long)]], [long, long, [size(long), size(long)]], [long, 'It is', [size(long), 'It is']]]) {
    for (const after of [[], called, [said('u3', 'go on'), modelSaid('a3', textBlock('Done.'))]]) {
      const frame = await historyOf([said('u1', 'one'), said('u2', asked), ...after], [{ submission: 'sub-u2', text }]);
      assert.deepEqual([frame.history.slice(0, 2).map((m) => m.message.content), frame.stopped?.map((one) => one.text), frame.truncated], [['one', shown[0]], [shown[1]], undefined], `${after.length} after it`);
      assert.ok(Buffer.byteLength(JSON.stringify(frame)) <= CLAUDE_ATTACH_HISTORY_MAX + 100);
    }
  }
});

test('a record that cannot be read, or that does not answer, holds no history up: it goes without the field', async (t) => {
  const lines = [said('u1', 'one')];
  const failed = await historyOf(lines, () => Promise.reject(new Error('journal blob missing')));
  assert.deepEqual([failed.stopped, failed.history.length], [undefined, 1]);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const one = client();
  let asked;
  hubOn({ history: async () => ({ lines, submissionOf: () => undefined }) }).join(one, stoppedDoor((signal) => ((asked = signal), new Promise(() => {}))));
  await tick();
  assert.equal(one.frames.length, 0, 'waited for');
  assert.equal(asked.aborted, false);
  t.mock.timers.tick(5_000);
  await tick();
  assert.deepEqual([one.frames[0].stopped, one.frames[0].history.length], [undefined, 1]);
  assert.equal(asked.aborted, true, 'the read is told to ask for nothing more');
});
