// The ACP adapter's mapping (design TDD §3.2) on the fake ACP agent: initialize against the recipe's declares, our tools
// as one loopback MCP server (HTTP or stdio), session/prompt and session/update as send() and AdapterEvents, permission
// requests through the host's gate and never an allow_always, the stop reasons, the history a load replays kept off the
// timeline, and the child's private HOME and environment.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test as nodeTest } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { ACP_CODES, acpAdapter } from '@parcha/agentrun-harness-acp';
import { stateFiles } from '../dist/state.js';
import { fakeEvents, fakeRecipe, openSession, resolvedRecords, scratch, streamRecords, tool, toolEffects, until } from './helpers.mjs';

const test = (name, fn) => nodeTest(name, { timeout: 60_000 }, fn);
const texts = (events) => events.filter((e) => e.type === 'text').map((e) => e.delta).join('');

test('a recipe that declares session/load the agent does not advertise refuses with a named code', async (t) => {
  const recipe = fakeRecipe(scratch(), { script: [{ say: 'hi' }], advertiseLoad: false });
  const { session } = await openSession(t, recipe);
  await session.send('go');
  const end = await session.turnEnd();
  assert.equal(end.status, 'failed');
  assert.match(end.error, new RegExp(`^${ACP_CODES.capabilityMismatch}: `), end.error);
  assert.match(end.error, /session\/load/);
  assert.equal(fakeEvents(recipe).some((e) => e.type === 'prompt'), false, 'nothing was prompted');
});

test('a recipe that declares MCP over HTTP the agent does not advertise refuses with a named code', async (t) => {
  const recipe = fakeRecipe(scratch(), { script: [{ say: 'hi' }], advertiseHttp: false });
  const { session } = await openSession(t, recipe);
  await session.send('go');
  const end = await session.turnEnd();
  assert.equal(end.status, 'failed');
  assert.match(end.error, new RegExp(`^${ACP_CODES.capabilityMismatch}: `));
  assert.match(end.error, /http/i);
});

test('a recipe that asks for plan billing names its limits, and proxy billing needs a proxy', () => {
  const base = { id: 'x', command: process.execPath, declares: { load: false, mcp: 'stdio' } };
  assert.throws(() => acpAdapter({ recipe: { ...base, billing: { kind: 'plan' } } }), /maxTurns/);
  assert.throws(() => acpAdapter({ recipe: { ...base, billing: { kind: 'proxy' } } }), /proxy/);
  assert.throws(() => acpAdapter({ recipe: { ...base, billing: { kind: 'plan', maxTurns: 1, maxToolCalls: 1 }, state: ['../outside'] } }), /inside/);
  assert.throws(() => acpAdapter({ recipe: { ...base, billing: { kind: 'plan', maxTurns: 1, maxToolCalls: 1 }, files: { '/etc/passwd': 'x' } } }), /inside/);
});

for (const http of [true, false]) {
  test(`our tools reach the agent as one MCP server over ${http ? 'HTTP' : 'stdio'}, each call once on the timeline under the agent's id`, async (t) => {
    const recipe = fakeRecipe(scratch(), { script: [{ call: 'lookup', args: { q: 'x' } }, { sayLastResult: true }], http });
    const ran = [];
    const { session, events, store } = await openSession(t, recipe, { tools: [tool('lookup', (args) => (ran.push(args), 'found it'))] });
    await session.send('go');
    const end = await session.turnEnd();
    assert.equal(end.status, 'completed', end.error);
    assert.deepEqual(ran, [{ q: 'x' }]);
    const opened = fakeEvents(recipe).find((e) => e.type === 'new');
    assert.deepEqual(opened.mcp, [http ? 'http' : 'stdio'], 'one server, on the declared transport');
    const starts = events.filter((e) => e.type === 'tool_start');
    assert.deepEqual(starts.map((e) => [e.name, e.callId]), [['lookup', 'call_0']], "one start, under the agent's own id");
    assert.deepEqual(events.filter((e) => e.type === 'tool_end').map((e) => [e.callId, e.result]), [['call_0', 'found it']]);
    assert.equal(texts(events), 'found it', 'the agent read the result');
    assert.equal((await toolEffects(store, 'lookup')).length, 1, 'one intent');
    assert.equal(events.at(-1).type, 'turn_end');
  });
}

test('a permission request for our own tool, on a recipe that declares the title tie (Cursor), is answered allow_once, never allow_always, and the gate decides the call', async (t) => {
  // Was run as Goose, whose recipe has no tie now: Goose asks nothing for our tools (goose-permission.test.mjs).
  const recipe = fakeRecipe(scratch(), { script: [{ call: 'lookup' }, { sayLastResult: true }], style: 'cursor', askMcp: true });
  const asked = [];
  const { session, events } = await openSession(t, recipe, {
    tools: [tool('lookup', () => 'found')],
    gate: async (call) => (asked.push(call), { deny: 'not this one' }),
  });
  await session.send('go');
  await session.turnEnd();
  const permissions = fakeEvents(recipe).filter((e) => e.type === 'permission');
  assert.deepEqual(permissions.map((e) => e.kind), ['allow_once'], 'allowed once at the protocol, never always');
  assert.deepEqual(asked.map((c) => [c.tool, c.callId]), [['lookup', 'call_0']], 'the gate is asked about the call itself');
  assert.match(texts(events), /not this one/, "the model read the gate's words");
});

test("an agent's own tool asks the host's gate; a deny answers reject_once and the call never runs", async (t) => {
  const dir = scratch();
  const nativeLog = join(dir, 'native.log');
  const recipe = fakeRecipe(dir, { script: [{ native: 'execute', title: 'Run rm -rf /tmp/x', input: { command: 'rm -rf /tmp/x' } }, { sayLastResult: true }], style: 'cursor', nativeLog });
  const asked = [];
  const { session, store } = await openSession(t, recipe, { gate: async (call) => (asked.push(call), { deny: 'no shell' }) });
  await session.send('go');
  const end = await session.turnEnd();
  assert.equal(end.status, 'completed', end.error);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].tool, 'acp_execute');
  assert.equal(asked[0].args.title, 'Run rm -rf /tmp/x');
  assert.deepEqual(asked[0].args.input, { command: 'rm -rf /tmp/x' });
  assert.deepEqual(fakeEvents(recipe).filter((e) => e.type === 'permission').map((e) => e.kind), ['reject_once']);
  assert.throws(() => readFileSync(nativeLog, 'utf8'), /ENOENT/, 'never ran');
  const journaled = await streamRecords(store, 'acp.permission');
  assert.deepEqual(journaled.map((r) => [r.type, r.callId === asked[0].callId]), [['asked', true], ['answered', true], ['given', true]]);
  assert.equal(journaled[1].answer, 'deny');
});

test("an agent's own tool that asks nothing (a Cursor edit) runs without the gate, and its reported status is never trusted", async (t) => {
  const dir = scratch();
  const nativeLog = join(dir, 'native.log');
  const recipe = fakeRecipe(dir, { script: [{ native: 'edit', title: 'Edit notes.md' }, { say: 'edited' }], style: 'cursor', nativeLog });
  const asked = [];
  const { session, events } = await openSession(t, recipe, { gate: async (call) => (asked.push(call), 'allow') });
  await session.send('go');
  assert.equal((await session.turnEnd()).status, 'completed');
  assert.deepEqual(asked, [], 'no permission request, so no gate');
  assert.equal(events.some((e) => e.type === 'tool_start' || e.type === 'tool_end'), false, "ACP's own report of the call is not a host call");
});

test('an answer cut at the output limit (max_tokens) completes the turn with stopReason length', async (t) => {
  const recipe = fakeRecipe(scratch(), { script: [{ say: 'The answer is', cut: true }] });
  const { session, events } = await openSession(t, recipe);
  await session.send('go');
  const end = await session.turnEnd();
  assert.equal(end.status, 'completed');
  assert.deepEqual(events.at(-1), { type: 'turn_end', status: 'completed', stopReason: 'length' });
  assert.equal(texts(events), 'The answer is');
});

test('a second turn goes to the same agent session; a load on another runner replays its history off the timeline', async (t) => {
  const store = memorySessionStore();
  const recipe = fakeRecipe(scratch(), { script: [{ say: 'one' }, { say: 'two' }, { sayLastSteer: true }] });
  const first = await openSession(t, recipe, { store });
  await first.session.send('go');
  await first.session.turnEnd();
  await first.session.send('again');
  await first.session.turnEnd();
  assert.equal(texts(first.events), 'onetwo');
  await first.session.close();
  // Another runner: a new adapter and sessions folder, the same records.
  const second = await openSession(t, recipe, { store });
  await second.session.send('third');
  const end = await second.session.turnEnd();
  assert.equal(end.status, 'completed', end.error);
  assert.equal(texts(second.events), 'third', 'only the new answer: the replayed history stays off the timeline');
  const loaded = fakeEvents(recipe).filter((e) => e.type === 'load');
  assert.equal(loaded.length, 1, 'the agent loaded its session');
  assert.equal(loaded[0].steps, 2, 'its history came back from the mirror in the records');
});

test('with no load, a new agent process gets the conversation so far as a context note', async (t) => {
  const store = memorySessionStore();
  const recipe = fakeRecipe(scratch(), { script: [{ say: 'one' }, { sayLastSteer: true }], load: false, http: false });
  const first = await openSession(t, recipe, { store });
  await first.session.send('go');
  await first.session.turnEnd();
  await first.session.close();
  const second = await openSession(t, recipe, { store });
  await second.session.send('second');
  assert.equal((await second.session.turnEnd()).status, 'completed');
  assert.equal(texts(second.events), 'second', 'the model went on at its next step');
  const prompts = fakeEvents(recipe).filter((e) => e.type === 'prompt');
  assert.equal(prompts.length, 2);
  assert.match(prompts[1].text[0], /^\[Context\]/);
  assert.match(prompts[1].text[0], /- user: go/);
  assert.match(prompts[1].text[0], /- assistant: one/);
  assert.equal(prompts[1].text.at(-1), 'second');
});

test("a context note carries each earlier call's input and result, each cut to a bound that says so", async (t) => {
  const store = memorySessionStore();
  const recipe = fakeRecipe(scratch(), { script: [{ call: 'lookup', args: { q: 'the input' } }, { call: 'fail' }, { say: 'one' }, { sayLastResult: true }], load: false, http: false });
  const long = `found it ${'y'.repeat(10_000)}`;
  const tools = [tool('lookup', () => long), { ...tool('fail', () => ''), call: async () => ({ text: 'the tool broke', isError: true }) }];
  const first = await openSession(t, recipe, { store, tools });
  await first.session.send('go');
  assert.equal((await first.session.turnEnd()).status, 'completed');
  await first.session.close();
  const second = await openSession(t, recipe, { store, tools });
  await second.session.send('second');
  assert.equal((await second.session.turnEnd()).status, 'completed');
  const note = fakeEvents(recipe).filter((e) => e.type === 'prompt')[1].text[0];
  assert.match(note, /^\[Context\]/);
  assert.match(note, /- lookup\(\{"q":"the input"\}\), call call_0: completed\. Its result:\n {4}found it y/, note.slice(0, 600));
  assert.match(note, /… \[\d+ more characters\]/, 'a long result is cut and says so');
  assert.ok(note.length < 8_000, `the note is bounded: ${note.length} characters`);
  assert.match(note, /- fail\(\{\}\), call call_1: failed: the tool broke/);
});

test('a stop while the proxy starts closes the proxy that comes back and never starts the agent', async (t) => {
  const recipe = fakeRecipe(scratch(), { script: [{ say: 'never' }] }, { billing: { kind: 'proxy' } });
  let give;
  let closed = 0;
  const proxy = () => new Promise((resolve) => (give = () => resolve({ env: { FAKE_PROXY: '1' }, close: async () => void (closed += 1) })));
  const { session, stop } = await openSession(t, recipe, { options: { proxy } });
  await session.send('go');
  await until(() => give, 'the proxy to be asked for');
  stop(new Error('the run let go'));
  // The proxy comes back after the stop's clean-up is done.
  await new Promise((resolve) => setTimeout(resolve, 500));
  give();
  await session.turnEnd().catch(() => undefined);
  await until(() => closed === 1, 'the proxy to be closed', 5_000).catch(() => undefined);
  assert.equal(closed, 1, 'the proxy that came back after the stop was closed');
  assert.equal(fakeEvents(recipe).some((e) => e.type === 'start'), false, 'the agent was never started');
});

test("the proxy hook is given the session's booking, its tools' names and a halt of its drive, and its env reaches the agent", async (t) => {
  const recipe = fakeRecipe(scratch(), { script: [{ hang: true }] }, { billing: { kind: 'proxy' } });
  const asked = [];
  let closed = 0;
  const proxy = async (session) => {
    asked.push(session);
    return { env: { FAKE_PROXY_URL: 'http://127.0.0.1:1' }, close: async () => void (closed += 1) };
  };
  const tools = [tool('lookup', () => 'found'), tool('note', () => 'noted')];
  const booked = [];
  const models = { beforeRequest: async (request) => (booked.push(['asked', request.turn]), { turn: request.turn }), afterRequest: async (usage, ticket) => void booked.push(['booked', ticket?.turn, usage.output]) };
  const { session } = await openSession(t, recipe, { tools, models, options: { proxy } });
  await session.send('go');
  await until(() => fakeEvents(recipe).some((e) => e.type === 'prompt'), 'the prompt to reach the agent');
  assert.equal(asked.length, 1);
  // The runner's booking: the proxy asks it before each paid request and books each on it (the adapter keeps the cap's
  // cut of the turn's answer request as it passes, keptCapCuts).
  const ticket = await asked[0].models.beforeRequest({ model: 'm', turn: 7 });
  await asked[0].models.afterRequest({ input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, ticket);
  assert.deepEqual(booked, [['asked', 7], ['booked', 7, 2]], "the runner's booking: the proxy asks it before each paid request and books each");
  assert.deepEqual(asked[0].tools, ['lookup', 'note']);
  assert.ok(fakeEvents(recipe).find((e) => e.type === 'start').env.includes('FAKE_PROXY_URL'));
  // What the proxy sees end the turn (a provider's content filter) ends the drive with its reason.
  asked[0].halt(new Error('the provider stopped on its content filter'));
  const end = await session.turnEnd();
  assert.equal(end.status, 'failed');
  assert.match(end.error, /content filter/);
  await until(() => closed === 1, 'the proxy to be closed', 5_000);
});

test("the session's instructions go as the system prompt the agent advertises, else ahead of the first prompt", async (t) => {
  const withSystem = fakeRecipe(scratch(), { script: [{ say: 'ok' }], systemPrompt: true });
  const a = await openSession(t, withSystem, { system: ['Be brief.'] });
  await a.session.send('go');
  await a.session.turnEnd();
  assert.equal(fakeEvents(withSystem).find((e) => e.type === 'new').system, 'Be brief.');
  assert.deepEqual(fakeEvents(withSystem).find((e) => e.type === 'prompt').text, ['go']);
  const without = fakeRecipe(scratch(), { script: [{ say: 'ok' }] });
  const b = await openSession(t, without, { system: ['Be brief.'] });
  await b.session.send('go');
  await b.session.turnEnd();
  const prompt = fakeEvents(without).find((e) => e.type === 'prompt').text;
  assert.equal(prompt.length, 2);
  assert.match(prompt[0], /Be brief\./);
  assert.equal(prompt[1], 'go');
});

test("a recipe's instructions reach the agent on their own, and after the session's own when it has some", async (t) => {
  const told = 'Write files with a shell command.';
  const alone = fakeRecipe(scratch(), { script: [{ say: 'ok' }], systemPrompt: true }, { instructions: told });
  const a = await openSession(t, alone);
  await a.session.send('go');
  await a.session.turnEnd();
  assert.equal(fakeEvents(alone).find((e) => e.type === 'new').system, told);
  const both = fakeRecipe(scratch(), { script: [{ say: 'ok' }], systemPrompt: true }, { instructions: told });
  const b = await openSession(t, both, { system: ['Be brief.'] });
  await b.session.send('go');
  await b.session.turnEnd();
  assert.equal(fakeEvents(both).find((e) => e.type === 'new').system, `Be brief.\n\n${told}`);
  // An agent with no system prompt gets them ahead of the first prompt, as it gets the session's own.
  const plain = fakeRecipe(scratch(), { script: [{ say: 'ok' }] }, { instructions: told });
  const c = await openSession(t, plain);
  await c.session.send('go');
  await c.session.turnEnd();
  const prompt = fakeEvents(plain).find((e) => e.type === 'prompt').text;
  assert.equal(prompt.length, 2);
  assert.match(prompt[0], /Write files with a shell command\./);
  assert.equal(prompt[1], 'go');
});

test("a loaded conversation the agent was never given the recipe's instructions in gets them, once, ahead of its next prompt", async (t) => {
  const told = 'Write files with a shell command.';
  // Begun before the recipe had instructions (an upgrade), on an agent with no system prompt: session/load carries none
  // for it, so before, a loaded conversation never got them.
  const store = memorySessionStore();
  const before = fakeRecipe(scratch(), { script: [{ say: 'one' }, { say: 'two' }, { say: 'three' }] });
  const after = { ...before, instructions: told };
  for (const [recipe, words] of [[before, 'go'], [after, 'again'], [after, 'more']]) {
    const { session } = await openSession(t, recipe, { store, system: ['Be brief.'] });
    await session.send(words);
    assert.equal((await session.turnEnd()).status, 'completed');
    await session.close();
  }
  assert.equal(fakeEvents(before).filter((e) => e.type === 'load').length, 2, 'both later runs loaded the session');
  const prompts = fakeEvents(before).filter((e) => e.type === 'prompt').map((e) => e.text);
  assert.equal(prompts[1].length, 2);
  assert.match(prompts[1][0], /Write files with a shell command\./);
  assert.doesNotMatch(prompts[1][0], /Be brief/, "the recipe's alone: the session's own are in its history already");
  assert.equal(prompts[1][1], 'again');
  assert.deepEqual(prompts[2], ['more'], 'once: the next load does not repeat them');
  // Given them on a new session (ahead of its first prompt): a load never repeats them.
  const fresh = memorySessionStore();
  const plain = fakeRecipe(scratch(), { script: [{ say: 'one' }, { say: 'two' }] }, { instructions: told });
  for (const words of ['go', 'again']) {
    const { session } = await openSession(t, plain, { store: fresh });
    await session.send(words);
    assert.equal((await session.turnEnd()).status, 'completed');
    await session.close();
  }
  const given = fakeEvents(plain).filter((e) => e.type === 'prompt').map((e) => e.text);
  assert.equal(given[0].length, 2);
  assert.deepEqual(given[1], ['again']);
});

// A runner that dies in the turn that carried the instructions, before the agent's history was copied back: the next
// runner loads the history from before that turn, which does not hold them.
const crashedTelling = async (t, { before, during, after, system = [] }) => {
  const store = memorySessionStore();
  if (before) {
    const { session } = await openSession(t, before, { store, system });
    await session.send('go');
    assert.equal((await session.turnEnd()).status, 'completed');
    await session.close();
  }
  const first = await openSession(t, during, { store, system });
  await first.session.send('again');
  await until(() => fakeEvents(during).some((e) => e.type === 'hang'), 'the turn to start');
  first.stop(new Error('the runner died'));
  await first.session.turnEnd().catch(() => undefined);
  await first.session.close().catch(() => undefined);
  const second = await openSession(t, after, { store, system });
  assert.equal(second.session.state, 'open_turn', 'the turn the crash cut is open');
  await second.session.recover();
  assert.equal((await second.session.turnEnd()).status, 'completed');
  await second.session.close();
  const third = await openSession(t, after, { store, system });
  await third.session.send('more');
  assert.equal((await third.session.turnEnd()).status, 'completed');
  return fakeEvents(during).filter((e) => e.type === 'prompt').map((e) => e.text);
};

test("a runner that dies in the turn carrying a recipe's new instructions, before the history holding them is copied back: the next load gives them again", async (t) => {
  const told = 'Write files with a shell command.';
  const dir = scratch();
  const before = fakeRecipe(dir, { script: [{ say: 'one' }] });
  const during = fakeRecipe(dir, { script: [{ say: 'one' }, { hang: true }] }, { instructions: told });
  const after = fakeRecipe(dir, { script: [{ say: 'one' }, { say: 'two' }, { say: 'three' }] }, { instructions: told });
  const prompts = await crashedTelling(t, { before, during, after, system: ['Be brief.'] });
  assert.equal(fakeEvents(before).filter((e) => e.type === 'load').length, 3, 'every later run loaded the session');
  assert.match(prompts[1][0], /Write files with a shell command\./, 'the cut turn carried them');
  assert.match(prompts[2].join('\n'), /\[Recovery\]/);
  assert.match(prompts[2][0], /Write files with a shell command\./, "the loaded history never got them: the recovery's prompt carries them");
  assert.doesNotMatch(prompts[2][0], /Be brief/, "the recipe's alone: the session's own are in its history already");
  assert.deepEqual(prompts[3], ['more'], 'once: given with a history copied back, the next load does not repeat them');
});

test('a runner that dies in the first turn of a new session, before the history holding its instructions is copied back: the next load gives them all', async (t) => {
  const told = 'Write files with a shell command.';
  const dir = scratch();
  const during = fakeRecipe(dir, { script: [{ hang: true }] }, { instructions: told });
  const after = fakeRecipe(dir, { script: [{ say: 'one' }, { say: 'two' }] }, { instructions: told });
  const prompts = await crashedTelling(t, { during, after, system: ['Be brief.'] });
  assert.equal(fakeEvents(during).filter((e) => e.type === 'load').length, 2, 'both later runs loaded the session');
  assert.match(prompts[0][0], /Be brief\.[\s\S]*Write files with a shell command\./, 'the cut turn carried them');
  assert.match(prompts[1].join('\n'), /\[Recovery\]/);
  assert.match(prompts[1][0], /Be brief\.[\s\S]*Write files with a shell command\./, "the session's own and the recipe's: its history holds neither");
  assert.deepEqual(prompts[2], ['more'], 'once');
});

test('the agent runs in a private HOME with the environment allowlist, in a process group of its own', async (t) => {
  const recipe = fakeRecipe(scratch(), { script: [{ say: 'ok' }] }, { env: { FAKE_SETTING: '1' } });
  const sessionsDir = join(scratch(), 'sessions');
  const { session } = await openSession(t, recipe, { sessionsDir, options: { env: { PATH: process.env.PATH, LANG: 'C', HOST_SECRET: 'never', OPENAI_API_KEY: 'never' } } });
  await session.send('go');
  await session.turnEnd();
  const start = fakeEvents(recipe).find((e) => e.type === 'start');
  assert.ok(start.home.startsWith(sessionsDir), `HOME is the session's own: ${start.home}`);
  const allowed = new Set(['PATH', 'LANG', 'TZ', 'HOME', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'GIT_CEILING_DIRECTORIES', 'FAKE_SETTING']);
  const extra = start.env.filter((name) => !allowed.has(name) && !/^(PWD|SHLVL|_)$/.test(name));
  assert.deepEqual(extra, [], 'nothing else is inherited');
  assert.ok(start.env.includes('FAKE_SETTING'), "the recipe's own env is given");
  assert.notEqual(start.pgid, Number(readFileSync('/proc/self/stat', 'utf8').replace(/^.*\) /s, '').split(' ')[2]), 'its own process group');
});

test("the agent's session store is mirrored into the records at turn end, credentials left out", async (t) => {
  const recipe = fakeRecipe(scratch(), { script: [{ say: 'ok' }] }, { state: ['.fake-acp', '.config/creds'], files: { '.config/creds/token.json': '{"token":"secret"}' } });
  const { session, store } = await openSession(t, recipe);
  await session.send('go');
  await session.turnEnd();
  const mirrored = [...stateFiles(await resolvedRecords(store, 'acp.state'))];
  assert.ok(mirrored.some(([path, bytes]) => path.startsWith('.fake-acp/sessions/') && bytes.length > 0), JSON.stringify(mirrored.map(([path]) => path)));
  assert.equal(mirrored.some(([path]) => /token/.test(path)), false, 'a credential file is never mirrored');
});
