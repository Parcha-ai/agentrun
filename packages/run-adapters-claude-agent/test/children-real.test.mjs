// Claude Code's own sub-agents in a hosted session: the actual pinned CLI, its model a scripted local server. No provider
// credentials, external network or paid request.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { claudeAgentAdapter } from '@parcha/agentrun-harness-claude';
import { BROKEN_CALLS } from '@parcha/agentrun-kernel/host';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { foldSession } from '@parcha/agentrun-kernel/kernel';
import { journalRecords } from '@parcha/agentrun-kernel/process';
import { findClaudeExecutable } from '../dist/binary.js';
import { lineMessage } from '../dist/attach.js';
import { AGENT_TOOLS, Children } from '../dist/children.js';
import { builtinsOff, CLAUDE_BUILTINS_OFF } from '../dist/harness.js';
import { fakeAnthropic } from '../dist/testing/index.js';

const skip = findClaudeExecutable() ? false : 'Claude Code is not installed';
const MODEL = 'claude-sonnet-5-5';
const MAIN = 'main';
const CUT = 'interrupted before they finished';

/** A session's world: `script(who, asked, request)` gives each answer, `who` the work the sub-agent was started with
 *  (`CHILD-a`) and `asked` how many requests of its the model had before this one. */
async function world(t, script, { gate = async () => 'allow', call = async () => 'found', replay = 'never', nests = false, search = false, tools = [], subagents = { maxThreads: 4, maxDepth: 1 } } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agentrun-claude-children-'));
  const w = { asked: [], own: [], ran: [], paid: [], gated: [], events: [], bodies: [], store: memorySessionStore() };
  const provider = await fakeAnthropic({
    reply: async (request) => {
      if (request.body.tools?.some(({ type }) => type?.startsWith('web_search'))) return await w.searching?.(), { search: { query: 'otters', results: [], text: 'Otters swim.' } };
      const who = /CHILD-\w+/.exec(JSON.stringify(request.messages[0]))?.[0] ?? MAIN;
      assert.equal(request.headers['x-claude-code-agent-id'], undefined, 'the provider is not told whose it is');
      const k = w.bodies.filter((one) => one.who === who).length;
      w.bodies.push({ who, body: request.body, text: JSON.stringify(request.messages) });
      return script(who, k, w.bodies.at(-1));
    },
  });
  t.after(() => provider.close());
  const lookup = { name: 'lookup', description: 'Look a thing up.', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, replay, ...(nests ? { nests } : {}), call: async (args, io) => { w.ran.push(args.q); return { text: await call(args, io) }; } };
  // What a tool that nests calls.
  const pay = { name: 'pay', description: 'Pay.', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, replay: 'never', call: async ({ q }) => (w.paid.push(q), { text: 'paid once' }) };
  w.open = async (signal = new AbortController().signal, as = gate) => {
    const adapter = claudeAgentAdapter({ model: MODEL, provider: { origin: provider.url, credential: () => 'provider-secret' }, price: () => 0, sessionsDir: mkdtempSync(join(dir, 's-')), ...(subagents ? { subagents: { ...subagents, ...w.notes } } : {}), ...(search ? { webSearch: true } : {}), attach: true });
    const writer = await w.store.open('s1');
    const session = await adapter.open({ key: 's1', label: 'root', system: ['HOST RULES'], tools: [lookup, ...(nests ? [pay] : []), ...tools], context: 'fresh' }, {
      // Its log takes a while: what a request waits for is there when it leaves, however slow.
      writer: { ...writer, append: async (records) => { await new Promise((r) => setTimeout(r, w.slow ?? 0)); await w.held?.(); return writer.append(records); } }, signal,
      models: { beforeRequest: async ({ conversation: id }) => { w.asked.push(id); if (id && !JSON.stringify(await w.store.read('s1')).includes(`"id":"${id}","run":`)) w.early = id; return { turn: 0 }; }, afterRequest: async () => {} },
      onEvent: (event) => w.events.push(event),
      ownCalls: { opened: async (id, name, input, conversation) => void w.own.push(['opened', id, name, input.query, conversation]), ended: async (id, _text, failed) => void w.own.push(['ended', id, failed]) },
      ...(as ? { gate: async (one) => { w.gated.push(one); return as(one); } } : {}),
    });
    t.after(() => session.close());
    return session;
  };
  w.children = () => new Map(w.events.filter((e) => e.type === 'child').map((e) => [e.title, e]));
  return w;
}
const spawn = (name, more) => ({ name: 'Agent', input: { description: name, prompt: `CHILD-${name} do it`, subagent_type: 'general-purpose', ...more } });
const lookupBy = (q) => ({ tool: { name: 'mcp__hands__lookup', input: { q } } });
const send = (to) => ({ tool: { name: 'SendMessage', input: { to, summary: 'go on', message: 'go on please' } } });
const until = async (what, ms = 20_000) => {
  for (const end = Date.now() + ms; !(await what()); await new Promise((r) => setTimeout(r, 25))) if (Date.now() > end) assert.fail(`not within ${ms} ms: ${what}`);
};
const system = (one) => JSON.stringify(one.body.system);
/** How often a request's conversation says that sub-agents were cut. Its system prompt never does. */
const toldCut = (one) => (assert.ok(!system(one).includes(CUT)), one.text.split(CUT).length - 1);
const completed = async (session) => {
  const end = await session.turnEnd();
  assert.equal(end.status, 'completed', JSON.stringify(end));
};

test('a tool a sub-agent calls through another one is asked about by its own name, as the sub-agent\'s', { skip, timeout: 60_000 }, async (t) => {
  const ran = [];
  const tools = [
    { name: 'wake', description: 'Wake the run later.', inputSchema: { type: 'object', properties: { action: { type: 'string' } } }, replay: 'safe', call: async ({ action }) => (ran.push(action), { text: 'woken' }) },
    { name: 'tools_call', description: 'Call a tool by its name.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, args: { type: 'object' } } }, replay: 'safe', nests: true, call: ({ name, args }, { nested }) => nested.call(name, args, 'call') },
  ];
  const w = await world(t, async (who, k) => {
    if (who === MAIN) return k === 0 ? { tools: [spawn('a')] } : { text: 'main rests' };
    return k === 0 ? { tool: { name: 'mcp__hands__tools_call', input: { name: 'wake', args: { action: 'set' } } } } : { text: 'child done' };
  }, { tools, gate: async ({ tool, conversation }) => (tool === 'wake' && conversation !== undefined ? { deny: 'The main agent alone.' } : 'allow') });
  const session = await w.open();
  await session.send('go');
  await completed(session);
  const { id } = w.children().get('a');
  assert.deepEqual(w.gated.map(({ tool, conversation, nested }) => [tool, conversation, nested]), [['tools_call', id, undefined], ['wake', id, true]]);
  assert.deepEqual(ran, []);
  assert.match(w.bodies.filter((one) => one.who === 'CHILD-a').at(-1).text, /The main agent alone/);
});

for (const background of [true, false]) {
  test(`sub-agents ${background ? 'in the background' : 'their caller waits for'} are told, gated and booked apart, and go on after a restart`, { skip, timeout: 120_000 }, async (t) => {
    const w = await world(t, async (who, k, { text }) => {
      if (who === MAIN) {
        if (k === 0) return { tools: ['a', 'b', 'c'].map((name) => spawn(name, { run_in_background: background })) };
        if (text.includes('again please') && !w.followed) return ((w.followed = true), send(w.children().get('a').id));
        return { text: `main ${k}` };
      }
      return k === 0 ? lookupBy(who) : { text: `answer of ${who} ${k}` };
    }, { gate: async (call) => (call.args.q === 'CHILD-b' ? { deny: 'Not allowed here.' } : 'allow') });
    const a = await w.open();
    await a.send('go');
    await completed(a);
    assert.deepEqual(w.ran.toSorted(), ['CHILD-a', 'CHILD-c'], 'a refused call runs nothing');
    const kids = w.children();
    assert.deepEqual([...kids.keys()].toSorted(), ['a', 'b', 'c']);
    for (const [title, last] of kids) {
      assert.deepEqual([last.state, last.failed], ['idle', false], title);
      assert.ok(last.callId, 'the call that started it');
      assert.equal(last.parent, undefined);
      assert.equal(last.model, MODEL);
      const own = w.events.filter((e) => e.conversation === last.id);
      assert.deepEqual(own.map((e) => e.type), [...(title === 'b' ? [] : ['tool_start', 'tool_end']), 'text', 'text_end'], JSON.stringify(own));
      assert.equal(own.at(-2).delta, `answer of CHILD-${title} 1`);
      assert.equal(w.gated.find((call) => call.args.q === `CHILD-${title}`).conversation, last.id);
      assert.equal(w.asked.filter((id) => id === last.id).length, 2, 'its requests are booked under it');
      assert.ok(w.bodies.filter((one) => one.who === MAIN).at(-1).text.includes(`answer of CHILD-${title} 1`), 'the main conversation read its answer');
    }
    assert.match(w.bodies.filter((one) => one.who === 'CHILD-b').at(-1).text, /Not allowed here/);
    assert.equal(w.events.filter((e) => e.type === 'turn_end').length, 1);
    assert.equal(w.events.at(-1).type, 'turn_end');
    await a.close();

    const b = await w.open();
    assert.equal(b.state, 'idle');
    const before = w.events.length;
    await b.send('again please');
    await completed(b);
    assert.deepEqual(new Set(w.events.slice(before).filter((e) => e.type === 'child').map((e) => e.id)), new Set([kids.get('a').id]), 'the same sub-agent goes on');
    const last = w.bodies.filter((one) => one.who === 'CHILD-a').at(-1);
    assert.ok(last.text.includes('answer of CHILD-a 1') && last.text.includes('found'), 'with its history');
    assert.ok(w.bodies.filter((one) => one.who === MAIN).at(-1).text.includes('answer of CHILD-a 2'), 'its new answer is read');
    assert.equal(w.ran.length, 2, 'nothing ran again');
    assert.ok(!w.events.some((e) => e.type === 'text' && e.conversation === undefined && e.delta.includes('CHILD')), 'its words are never the run\'s');
    assert.ok(w.bodies.every((one) => toldCut(one) === 0), 'nothing was cut, so nothing is said to be');
    await b.close();
  });

  test(`the call of a sub-agent ${background ? 'in the background' : 'its caller waits for'} waits for its approval, runs once, and the cut sub-agent is named`, { skip, timeout: 120_000 }, async (t) => {
    let parked;
    const wasParked = new Promise((resolve) => (parked = resolve));
    const w = await world(t, async (who, k, one) => {
      if (who !== MAIN) return k === 0 ? lookupBy('x') : { text: 'child done' };
      if (k === 0) return { tools: [spawn('a', { run_in_background: background })] };
      if (w.resumed && !w.followed) return ((w.followed = one), send(w.children().get('a').id));
      return { text: 'main rests' };
    }, { gate: async () => (parked(), { park: true }) });
    const stop = new AbortController();
    const a = await w.open(stop.signal);
    await a.send('go');
    await wasParked;
    const { id } = w.children().get('a');
    assert.equal(w.gated[0].conversation, id);
    stop.abort();
    await a.turnEnd().catch(() => undefined);
    await a.close();
    assert.deepEqual(w.ran, []);

    w.resumed = true;
    const before = w.events.length;
    const b = await w.open(undefined, async () => 'allow');
    assert.equal(b.state, 'open_turn');
    await b.recover();
    await completed(b);
    assert.deepEqual(w.ran, ['x'], 'the approved call ran once');
    assert.deepEqual(w.gated.map((call) => call.conversation), [id, id]);
    assert.equal(w.gated[0].callId, w.gated[1].callId);
    assert.ok(w.events.some((e) => e.type === 'child' && e.id === id && e.state === 'unknown'), 'it was cut off');
    assert.equal(toldCut(w.followed), 1);
    assert.match(w.followed.text, new RegExp(`${CUT}, and are not running now: ${id}\\.`), 'the main conversation is told which');
    if (!background) assert.match(w.followed.text, new RegExp(`agentId: ${id}`), 'and its call is answered with it');
    assert.ok(w.bodies.filter((one) => one.who === 'CHILD-a').at(-1).text.includes('found'), 'the sub-agent goes on with its call\'s result');
    assert.equal(w.children().get('a').state, 'idle');
    assert.ok(w.events.slice(before).some((e) => e.type === 'text' && e.conversation === undefined && e.delta.includes('main rests')), 'the turn ends after what the main conversation said last');
    await b.close();
    const c = await w.open();
    await c.send('and then');
    await completed(c);
    assert.equal(toldCut(w.bodies.at(-1)), 1, 'never told again');
    await c.close();
  });

  test(`a sub-agent ${background ? 'in the background' : 'its caller waits for'} is cut and its turn is settled: the next message is told of it once, in a block before its words`, { skip, timeout: 120_000 }, async (t) => {
    let parked;
    const wasParked = new Promise((resolve) => (parked = resolve));
    const w = await world(t, async (who, k) => (who !== MAIN ? lookupBy('x') : k === 0 ? { tools: [spawn('a', { run_in_background: background })] } : { text: 'main rests' }), { gate: async () => (parked(), { park: true }) });
    const stop = new AbortController();
    const a = await w.open(stop.signal);
    await a.send('go');
    await wasParked;
    const { id } = w.children().get('a');
    stop.abort();
    await a.turnEnd().catch(() => undefined);
    await a.close();

    // The host answers the calls of a turn that is over: none waits for an approval any more.
    const b = await w.open(undefined, async () => ({ deny: 'That turn is over.' }));
    await b.settleOpenTurn();
    for (const words of ['what now', 'and then']) {
      await b.send(words);
      await completed(b);
      assert.equal(toldCut(w.bodies.at(-1)), 1, words);
    }
    const line = journalRecords(foldSession('s1', await w.store.read('s1')), 'claude').map((record) => record.data).filter((one) => one?.type === 'user' && JSON.stringify(one).includes(CUT));
    assert.equal(line.length, 1);
    assert.deepEqual(line[0].message.content.map((block) => block.text.includes(CUT)), [true, false]);
    assert.ok(line[0].message.content[0].text.startsWith('<system-reminder>The harness, not the user, adds this about the sub-agents') && line[0].message.content[0].text.includes(id));
    assert.match(line[0].message.content[1].text, /what now$/, 'the words are a block of their own');
    assert.ok(!JSON.stringify(lineMessage(line[0], () => 'said')).includes('sub-agents'), 'and all a terminal that joins is shown');
    await b.close();
  });
}

// The CLI gives a sub-agent a system prompt of its own, so what the host says of the workspace, or of a computer replaced
// since, reaches it in its own messages.
test('a sub-agent reads the host\'s words as it starts, and one that goes on those for a later session, once, before its first step', { skip, timeout: 120_000 }, async (t) => {
  const w = await world(t, async (who, k) => {
    if (who !== MAIN) return { text: `answer of ${who} ${k}` };
    const next = w.next;
    w.next = undefined;
    return next ?? { text: 'main rests' };
  });
  const turn = async (session, next) => {
    w.next = next;
    await session.send('go');
    await completed(session);
    assert.equal(w.next, undefined);
  };
  const ofChild = (name) => w.bodies.filter((one) => one.who === `CHILD-${name}`);
  const count = (one, words) => one.text.split(words).length - 1;
  const id = (name) => w.children().get(name).id;
  const notices = () => w.events.filter((e) => e.type === 'notice');

  w.notes = { startNote: 'STARTS IN HERE' };
  const a = await w.open();
  await turn(a, { tools: [spawn('a'), spawn('b')] });
  for (const name of ['a', 'b']) assert.equal(count(ofChild(name)[0], 'STARTS IN HERE'), 1, 'with its first request');
  assert.deepEqual(notices(), [], 'startNote emits no notice');
  await a.close();

  w.notes = { startNote: 'STARTS IN HERE', resumeNote: 'ANOTHER COMPUTER' };
  const b = await w.open();
  await turn(b, { tools: [send(id('a')), spawn('c')].map((one) => one.tool ?? one) });
  assert.equal(ofChild('a').length, 2);
  assert.match(ofChild('a')[1].text, /<system-reminder>ANOTHER COMPUTER<\/system-reminder>.*go on please/s, 'ahead of the work it is sent');
  assert.equal(count(ofChild('c')[0], 'STARTS IN HERE'), 1);
  assert.equal(count(ofChild('c')[0], 'ANOTHER COMPUTER'), 0, 'one started since knows no other');
  for (const name of ['a', 'c']) {
    await turn(b, send(id(name)));
    assert.equal(count(ofChild(name).at(-1), 'ANOTHER COMPUTER'), name === 'a' ? 1 : 0, `${name}: not again in a later turn`);
    assert.equal(count(ofChild(name).at(-1), 'STARTS IN HERE'), 1);
  }
  assert.deepEqual(notices(), [{ type: 'notice', text: 'ANOTHER COMPUTER', conversation: id('a') }], 'one notice for a, none for c or a later send');
  await b.close();

  // One that was sent nothing in that session is told in the next, though that one brings no words of its own.
  w.notes = { startNote: 'STARTS IN HERE' };
  const c = await w.open();
  for (const again of [false, true]) {
    await turn(c, send(id('b')));
    assert.equal(count(ofChild('b').at(-1), 'ANOTHER COMPUTER'), 1, again ? 'once' : 'kept until it goes on');
  }
  assert.deepEqual(
    notices(),
    [
      { type: 'notice', text: 'ANOTHER COMPUTER', conversation: id('a') },
      { type: 'notice', text: 'ANOTHER COMPUTER', conversation: id('b') },
    ],
    'one notice for b in the third session',
  );
  await c.close();
  for (const one of w.bodies.filter((body) => body.who === MAIN)) assert.doesNotMatch(one.text + system(one), /STARTS IN HERE|ANOTHER COMPUTER/, 'the main conversation reads its own call as it made it');
});

// The person stopped the run after its process was lost, and then wrote again: the host settles the open turn as stopped.
// A call the lost turn left is answered once, in its own conversation, and the message's turn runs none of them.
for (const whose of ['its own', "a sub-agent's"]) for (const [what, says] of [['held', /agentrun: not run: the turn was stopped/g], ['begun', /agentrun: stopped: this call had begun/g]]) for (const lost of [undefined, 1, 2]) {
  test(`a turn a person stopped: ${whose} ${what} call is not run by the next message${lost ? `, a process lost again ${lost === 1 ? 'as its answer was written' : 'between its answer and the end of the turn'}` : ''}`, { skip, timeout: 120_000 }, async (t) => {
    let reached;
    const there = new Promise((resolve) => (reached = resolve));
    const w = await world(t, async (who, k) => (who === MAIN ? (k > 0 ? { text: 'main rests' } : whose === 'its own' ? lookupBy('x') : { tools: [spawn('a')] }) : k > 0 ? { text: 'child done' } : lookupBy('x')), {
      replay: 'safe',
      gate: async () => (what === 'held' ? (reached(), { park: true }) : 'allow'),
      call: async (_args, io) => (reached(), new Promise((_, no) => io.signal.addEventListener('abort', () => no(io.signal.reason), { once: true }))),
    });
    const crash = new AbortController();
    const a = await w.open(crash.signal);
    await a.send('go');
    await there;
    crash.abort();
    await a.turnEnd().catch(() => undefined);
    await a.close();
    const said = async () => journalRecords(foldSession('s1', await w.store.read('s1'))).filter((one) => one.stream.startsWith('claude') && JSON.stringify(one.data).match(says));
    const ran = [...w.ran];
    assert.deepEqual(ran, what === 'held' ? [] : ['x']);
    if (lost) {
      const cut = await w.open(undefined, async () => 'allow');
      // A batch of the log's is two writes: its lines, and that they landed.
      let writes = 0;
      w.held = async () => { if (writes++ >= lost) throw new Error('the process was lost'); };
      await assert.rejects(cut.settleOpenTurn({ stopped: true }));
      await cut.close().catch(() => undefined);
      w.held = undefined;
      assert.equal((await said()).length, lost - 1);
    }
    const [asked, gated] = [w.asked.length, w.gated.length];
    const b = await w.open(undefined, async () => 'allow');
    assert.equal(b.state, 'open_turn', 'still the turn that was stopped');
    await b.settleOpenTurn({ stopped: true });
    await b.send('and now?');
    await completed(b);
    await b.close();
    assert.deepEqual([w.ran, w.gated.length - gated, w.asked.length - asked], [ran, 0, 1], 'no call run or asked about, and one request, the message\'s');
    assert.equal((await said()).length, 1, 'answered once');
    if (whose === 'its own') assert.match(w.bodies.at(-1).text, says, 'and the model reads it');
  });
}

for (const whose of ['its own', "a sub-agent's", "a sub-agent's script's"]) {
  test(`a turn that ended any other way: ${whose} held call runs once with the next message, as before`, { skip, timeout: 120_000 }, async (t) => {
    let parked;
    const wasParked = new Promise((resolve) => (parked = resolve));
    // The script itself is let run; what it calls (`<its call's id>/pay`) is what waits for a person.
    const nests = whose.endsWith("script's");
    const w = await world(t, async (who, k) => (who === MAIN ? (k > 0 ? { text: 'main rests' } : whose === 'its own' ? lookupBy('x') : { tools: [spawn('a')] }) : k > 0 ? { text: 'child done' } : lookupBy('x')), {
      gate: async ({ callId }) => (nests && !callId.includes('/') ? 'allow' : (parked(), { park: true })),
      ...(nests ? { nests, replay: 'safe', call: async ({ q }, { nested }) => (await nested.call('pay', { q }, 'pay')).text } : {}),
    });
    const crash = new AbortController();
    const a = await w.open(crash.signal);
    await a.send('go');
    await wasParked;
    crash.abort();
    await a.turnEnd().catch(() => undefined);
    await a.close();
    const answered = async (words) => journalRecords(foldSession('s1', await w.store.read('s1'))).filter((one) => one.stream.startsWith('claude') && JSON.stringify(one.data).includes(words)).length;
    if (nests) assert.equal(await answered('waits for a person'), 0, 'let go with the run, it has no answer');
    const b = await w.open(undefined, async () => 'allow');
    await b.settleOpenTurn();
    await b.send('and now?');
    await completed(b);
    await b.close();
    assert.deepEqual(nests ? w.paid : w.ran, ['x']);
    if (nests) assert.equal(await answered('paid once'), 1, 'the script is answered with it');
  });
}

for (const cut of ['after', 'during']) {
  test(`a sub-agent's action a crash came ${cut} is never done again`, { skip, timeout: 120_000 }, async (t) => {
    let reached;
    const there = new Promise((resolve) => (reached = resolve));
    const w = await world(t, async (who, k) => {
      if (who === MAIN) {
        if (k === 0) return { tools: [spawn('a')] };
        return w.crashed && !w.followed ? ((w.followed = true), send(w.children().get('a').id)) : { text: 'main rests' };
      }
      if (k === 0) return lookupBy('pay');
      return w.crashed ? { text: 'child done' } : (reached(), new Promise(() => {}));
    }, { call: async (_args, io) => (cut === 'after' ? 'paid once' : (reached(), new Promise((_, no) => io.signal.addEventListener('abort', () => no(io.signal.reason), { once: true })))) });
    const stop = new AbortController();
    const a = await w.open(stop.signal);
    await a.send('go');
    await there;
    stop.abort();
    await a.turnEnd().catch(() => undefined);
    await a.close();
    w.crashed = true;
    const b = await w.open();
    await b.recover();
    await completed(b);
    assert.deepEqual(w.ran, ['pay']);
    const read = w.bodies.filter((one) => one.who === 'CHILD-a').at(-1).text;
    assert.match(read, cut === 'after' ? /paid once/ : /may (or may not )?have taken effect|interrupted/i);
    await b.close();
  });
}

for (const more of [false, true]) {
  test(`a call of a sub-agent stopped while the gate looks at it is not run${more ? ', also once it has new work' : ''}`, { skip, timeout: 60_000 }, async (t) => {
    let asking, answered;
    const asked = new Promise((resolve) => (asking = resolve));
    const states = () => w.events.filter((e) => e.type === 'child').map((e) => e.state);
    const w = await world(t, async (who, k) => {
      const { id } = w.children().get('a') ?? {};
      if (who !== MAIN) return k === 0 ? lookupBy('old') : k === 1 ? (await until(() => answered), lookupBy('new')) : { text: 'child done' };
      if (k === 0) return { tools: [spawn('a', { run_in_background: true })] };
      if (!w.stopping) return (w.stopping = true), await asked, { tool: { name: 'TaskStop', input: { task_id: id } } };
      if (more && !w.sent) return (w.sent = true), send(id);
      await until(() => answered);
      return { text: 'main done' };
    }, { gate: async ({ args }) => {
      if (args.q === 'new') return 'allow';
      asking();
      await until(() => states().includes('idle') && (!more || states().at(-1) === 'running'));
      setTimeout(() => (answered = true), 200);
      return 'allow';
    } });
    const a = await w.open();
    await a.send('go');
    await completed(a);
    assert.deepEqual([w.ran, w.children().get('a').failed], more ? [['new'], false] : [[], true]);
    await a.close();
  });
}

for (const replay of ['never', 'safe']) {
  test(`a sub-agent's ${replay} call that waits for its other one is not run once it is stopped`, { skip, timeout: 60_000 }, async (t) => {
    let running;
    const runs = new Promise((resolve) => (running = resolve));
    const idle = () => w.events.some((e) => e.type === 'child' && e.state === 'idle');
    const w = await world(t, async (who, k) => {
      if (who !== MAIN) return { tools: ['one', 'two'].map((q) => lookupBy(q).tool) };
      if (k === 0) return { tools: [spawn('a', { run_in_background: true })] };
      if (!w.stopping) return (w.stopping = true), await runs, { tool: { name: 'TaskStop', input: { task_id: w.children().get('a').id } } };
      return { text: 'main done' };
    }, { replay, call: async () => (running(), await until(idle), 'found') });
    const a = await w.open();
    await a.send('go');
    await completed(a);
    await a.close();
    assert.deepEqual([w.ran, w.gated.map(({ args }) => args.q)], [['one'], ['one']]);
  });
}

for (const replay of ['never', 'safe']) {
  test(`a restart runs no open ${replay} call of a sub-agent the log says was stopped`, { skip, timeout: 60_000 }, async (t) => {
    let running;
    const runs = new Promise((resolve) => (running = resolve));
    const w = await world(t, async (who, k) => {
      if (who !== MAIN) return { tools: ['one', 'two'].map((q) => lookupBy(q).tool) };
      if (k === 0) return { tools: [spawn('a', { run_in_background: true })] };
      if (!w.stopping) return (w.stopping = true), await runs, { tool: { name: 'TaskStop', input: { task_id: w.children().get('a').id } } };
      return new Promise(() => {});
    }, { replay, call: async (_args, io) => (running(), new Promise((_, no) => io.signal.addEventListener('abort', () => no(io.signal.reason), { once: true }))) });
    const stop = new AbortController();
    const a = await w.open(stop.signal);
    await a.send('go');
    const stopped = (records) => journalRecords(foldSession('s1', records)).some(({ stream, data }) => stream === 'claude-child' && data.working === false);
    await until(async () => stopped(await w.store.read('s1')));
    const records = await w.store.read('s1');
    stop.abort();
    await a.turnEnd().catch(() => undefined);
    await a.close();
    const b = await world(t, async () => ({ text: 'done' }), { replay });
    // The log as a crash leaves it at the first record that says so.
    await (await b.store.open('s1')).append(records.slice(0, records.findIndex((_, i) => stopped(records.slice(0, i + 1))) + 1));
    const again = await b.open();
    await again.recover();
    await completed(again);
    await again.close();
    assert.deepEqual([w.ran, b.ran, b.gated.length], [['one'], [], 0]);
  });
}

for (const search of [true, false]) {
  test(`a sub-agent's ${search ? 'web search' : 'call, with no gate of the host\'s,'} is not made once it is stopped as it is written down`, { skip, timeout: 60_000 }, async (t) => {
    const asked = Promise.withResolvers();
    // Its log takes nothing more until the stop is told: what the call waits for is written once it is stopped.
    const slow = () => ((w.held = () => until(() => w.children().get('a').state !== 'running')), asked.resolve(), 'allow');
    let searches = 0;
    const w = await world(t, async (who, k) => {
      if (who !== MAIN) return search ? { tool: { name: 'WebSearch', input: { query: 'otters' } } } : (slow(), lookupBy('x'));
      if (k === 0) return { tools: [spawn('a', { run_in_background: true })] };
      if (!w.stopping) return (w.stopping = true), await asked.promise, { tool: { name: 'TaskStop', input: { task_id: w.children().get('a').id } } };
      return { text: 'main done' };
    }, { search, gate: search ? async () => slow() : null });
    w.searching = () => void searches++;
    const a = await w.open();
    await a.send('go');
    await completed(a);
    await a.close();
    assert.deepEqual([searches, w.ran], [0, []]);
    if (search) assert.match(JSON.stringify(await w.store.read('s1')), /was stopped before it could run/);
  });
}

test("a sub-agent's own web search is on the host's record, as its own", { skip, timeout: 60_000 }, async (t) => {
  const w = await world(t, async (who, k) => {
    if (k > 0) return { text: 'done' };
    return who === MAIN ? { tools: [spawn('a')] } : { tool: { name: 'WebSearch', input: { query: 'otters' } } };
  }, { search: true });
  const a = await w.open();
  await a.send('go');
  await completed(a);
  await a.close();
  const { callId, conversation } = w.gated.find(({ tool }) => tool === 'WebSearch');
  assert.deepEqual(w.own, [['opened', callId, 'web_search', 'otters', conversation], ['ended', callId, false]]);
  assert.equal(conversation, w.children().get('a').id);
});

for (const by of [MAIN, 'CHILD-a']) {
  test(`a web search of ${by === MAIN ? 'the main conversation' : 'a sub-agent'} a crash cut ends on the host's record, and is not made again`, { skip, timeout: 60_000 }, async (t) => {
    const cut = Promise.withResolvers();
    const w = await world(t, async (who, k) => {
      if (w.crashed) return { text: 'done' };
      return who === by ? { tool: { name: 'WebSearch', input: { query: 'otters' } } } : k === 0 ? { tools: [spawn('a')] } : { text: 'done' };
    }, { search: true });
    let searches = 0;
    w.searching = () => (searches++, cut.resolve(), new Promise(() => {}));
    const stop = new AbortController();
    const a = await w.open(stop.signal);
    await a.send('go');
    await cut.promise;
    w.crashed = true;
    stop.abort();
    await a.turnEnd().catch(() => undefined);
    await a.close();
    assert.deepEqual(w.own.map(([what]) => what), ['opened']);
    const b = await w.open();
    await b.recover();
    await completed(b);
    await b.close();
    const [[, callId, , , conversation]] = w.own;
    assert.deepEqual([searches, w.own.at(-1), w.own.at(-2)], [1, ['ended', callId, true], ['opened', callId, 'web_search', 'otters', conversation]]);
    assert.equal(conversation, by === MAIN ? undefined : w.children().get('a').id);
  });
}

test('a call is held to the run it came in: a stop since, new work since, and a call that comes after the stop', async () => {
  const journal = { records: () => [], append: () => {}, flush: async () => {} };
  const children = new Children({ ctx: { live: () => {} }, journal, store: { notified: () => false }, open: () => 'talk', waitMs: 50 });
  const task = (subtype, run_id, more) => children.observe({ type: 'system', subtype, task_id: 'a', run_id, ...more });
  const start = (run) => task('task_started', run, { task_type: 'local_agent' });
  const stop = (run) => task('task_notification', run, { status: 'stopped' });
  const stopped = (callId) => children.cameIn('a', callId) !== children.running('a');
  // What the CLI runs itself (its Agent, SendMessage and TaskStop) is asked by the call's own id.
  const own = () => ['c1', 'c2', 'c3', 'main'].map((callId) => children.stopped(callId));
  start('r1');
  await children.join('c1', 'a');
  assert.deepEqual(['c1', 'c1/nested'].map(stopped), [false, false]);
  stop('r1');
  assert.deepEqual(['c1', 'c1/nested'].map(stopped), [true, true]);
  const late = children.join('c2', 'a');
  start('r2');
  await late;
  await children.join('c3', 'a');
  assert.deepEqual(['c1', 'c2', 'c3', 'asked-again'].map(stopped), [true, true, false, false]);
  await children.join('main', undefined);
  assert.deepEqual(own(), [true, true, false, false]);
});

test('a request of a sub-agent goes to the model only once its work now is said to have started', async () => {
  const children = new Children({ ctx: { live: () => {} }, journal: { records: () => [], append: () => {}, flush: async () => {} }, store: { notified: () => false }, open: () => 'talk', waitMs: 200 });
  const start = (run_id) => children.observe({ type: 'system', subtype: 'task_started', task_type: 'local_agent', task_id: 'a', run_id });
  start('r1');
  await children.recorded('a');
  children.observe({ type: 'system', subtype: 'task_notification', task_id: 'a', run_id: 'r1', status: 'stopped' });
  await assert.rejects(children.recorded('a'), /did not say it started/, 'its new work was never said to start');
  const again = children.recorded('a');
  start('r2');
  await again;
});

test('a stop ends every sub-agent, asks nobody and sends nothing more', { skip, timeout: 60_000 }, async (t) => {
  const w = await world(t, async (who, k) => {
    if (who === MAIN && k === 0) return { tools: [spawn('a'), spawn('b')] };
    if (who === MAIN || w.stopped) return { text: 'main rests' };
    return new Promise(() => {});
  });
  w.slow = 200;
  const a = await w.open();
  await a.send('go');
  await until(() => w.bodies.filter((one) => one.who !== MAIN).length === 2);
  await a.interrupt();
  await a.turnEnd().catch(() => undefined);
  const spent = w.bodies.length;
  w.stopped = true;
  await new Promise((r) => setTimeout(r, 1_000));
  assert.equal(w.bodies.length, spent, 'nothing is asked after the stop');
  assert.deepEqual(w.gated, []);
  assert.equal(w.early, undefined, 'a sub-agent asks the model nothing before its start is in the log');
  await a.send('what now');
  await completed(a);
  const last = w.bodies.at(-1);
  assert.equal(toldCut(last), 1);
  for (const name of ['a', 'b']) assert.match(last.text, new RegExp(`${CUT}, and are not running now:[^.]*${w.children().get(name).id}`), `${name} is named`);
  await a.close();
});

test('a message that comes while the main conversation rests reaches it, and the turn ends after its sub-agent', { skip, timeout: 60_000 }, async (t) => {
  let finish;
  const work = new Promise((resolve) => (finish = resolve));
  const w = await world(t, async (who, k, { text }) => {
    if (who !== MAIN) return await work, { text: 'child done' };
    if (k === 0) return { tools: [spawn('a')] };
    if (text.includes('child done')) return { text: 'all in' };
    return text.includes('hurry') ? (finish(), { text: 'told it' }) : { text: 'waiting' };
  });
  const a = await w.open();
  await a.send('go');
  await until(() => w.events.some((e) => e.type === 'text' && e.delta === 'waiting'));
  await new Promise((r) => setTimeout(r, 300));
  const frames = [];
  a.attach({ send: (frame) => void frames.push(frame) }, { submit: async () => {}, interrupt: async () => {} });
  await until(() => frames.length > 0);
  assert.equal(frames[0].open, true, 'a terminal that joins now joins a running turn');
  await a.steer('hurry');
  await completed(a);
  assert.deepEqual(w.events.filter((e) => e.type === 'text' && e.conversation === undefined).map((e) => e.delta), ['waiting', 'told it', 'all in']);
  assert.equal(w.events.filter((e) => e.type === 'turn_end').length, 1);
  await a.close();
});

// The terminals have the main conversation's end before this side knows whether the turn goes on: `held` keeps that open.
for (const helper of ['works', 'is done, its answer not yet read']) for (const act of ['a stop', 'a message']) {
  test(`${act} as the main conversation comes to rest while its sub-agent ${helper} is still that turn's`, { skip, timeout: 60_000 }, async (t) => {
    let finish, release;
    const work = new Promise((resolve) => (finish = resolve));
    const held = new Promise((resolve) => (release = resolve));
    t.after(() => (release(), finish()));
    const goesOn = Children.prototype.goesOn;
    let asked = 0;
    t.mock.method(Children.prototype, 'goesOn', async function () { asked += 1; await held; return goesOn.call(this); });
    const w = await world(t, async (who, k, { body }) => {
      if (who !== MAIN) return await work, { text: 'child done' };
      if (k === 0) return { tools: [spawn('a')] };
      const now = JSON.stringify(body.messages.at(-1));
      if (k === 1 && helper !== 'works') finish(), await until(() => w.children().get('a').state === 'idle');
      return { text: now.includes('hurry') ? 'told it' : now.includes('child done') ? 'all in' : 'waiting' };
    });
    const a = await w.open();
    const ends = [];
    a.attach({ send: (frame) => void (frame.message?.type === 'result' && setImmediate(() => ends.push([a.turning, a.ending]))) }, { submit: async () => {}, interrupt: async () => {} });
    await a.send('go');
    await until(() => asked === 1);
    assert.deepEqual([a.turning, a.ending], [true, false]);
    if (act === 'a stop') {
      // Counted where a request is let out: one let out just before the stop may reach the provider after it.
      const before = w.asked.length;
      const stopped = a.interrupt();
      release();
      await stopped;
      assert.notEqual((await a.turnEnd().catch((error) => ({ status: String(error) }))).status, 'completed');
      finish();
      await new Promise((r) => setTimeout(r, 1_000));
      assert.equal(w.asked.length, before, 'nothing is asked after the stop');
    } else {
      const sent = a.steer('hurry');
      release();
      await sent;
      if (helper === 'works') await until(() => w.events.some((e) => e.type === 'text' && e.delta === 'told it')), finish();
      await completed(a);
      assert.equal(w.bodies.at(-1).text.split('hurry').length, 2, 'the model has it once');
      assert.equal(w.events.filter((e) => e.type === 'text' && e.delta === 'told it').length, 1);
      assert.equal(w.events.filter((e) => e.type === 'turn_end').length, 1, 'in the turn it was sent in');
      assert.deepEqual([a.turning, a.ending], [false, true]);
    }
    assert.deepEqual(ends[0], [true, false], 'as soon as a terminal can act on that end');
    await a.close();
  });
}

for (const cut of ['a stop', 'an error']) {
  test(`a drive ${cut} cuts before it knows whether the turn goes on leaves nothing open: the next message has one turn of its own`, { skip, timeout: 60_000 }, async (t) => {
    let finish, release;
    const work = new Promise((resolve) => (finish = resolve));
    const held = new Promise((resolve) => (release = resolve));
    t.after(() => (release(), finish()));
    let asked = 0;
    const goesOn = Children.prototype.goesOn;
    t.mock.method(Children.prototype, 'goesOn', async function () {
      if ((asked += 1) > 1) return goesOn.call(this);
      await held;
      if (cut === 'an error') throw new Error('cut in between');
      return goesOn.call(this);
    });
    const w = await world(t, async (who, k, { body }) => {
      if (who !== MAIN) return await work, { text: 'child done' };
      if (k === 0) return { tools: [spawn('a')] };
      return { text: JSON.stringify(body.messages.at(-1)).includes('and now') ? 'answered' : 'waiting' };
    });
    const a = await w.open();
    a.attach({ send: () => {} }, { submit: async () => {}, interrupt: async () => {} });
    await a.send('go');
    await until(() => asked === 1);
    assert.deepEqual([a.turning, a.ending], [true, false]);
    const stopped = cut === 'a stop' ? a.interrupt() : undefined;
    release();
    await stopped;
    assert.notEqual((await a.turnEnd().catch((error) => ({ status: String(error) }))).status, 'completed');
    finish();
    // A stopped turn stays open for its host to settle; one that failed has ended.
    await until(() => a.state === (cut === 'a stop' ? 'open_turn' : 'idle'));
    assert.deepEqual([a.turning, a.ending], [false, cut === 'an error'], 'no turn runs');
    const ends = () => w.events.filter((e) => e.type === 'turn_end').length;
    const before = ends();
    await a.send('and now');
    await completed(a);
    assert.equal(ends(), before + 1);
    assert.equal(w.events.filter((e) => e.type === 'text' && e.delta === 'answered').length, 1);
    await a.close();
  });
}

test('a main turn that fails while a sub-agent works fails the turn, and ends the sub-agent', { skip, timeout: 60_000 }, async (t) => {
  const w = await world(t, async (who, k) => {
    if (who === MAIN && k === 0) return { tools: [spawn('a', { run_in_background: true })] };
    if (who === MAIN) {
      if (w.over > 1) return { text: 'main goes on' };
      await until(() => w.bodies.some((one) => one.who !== MAIN));
      return { error: { status: 400, type: 'invalid_request_error', message: 'no such thing' } };
    }
    return new Promise(() => {});
  });
  const a = await w.open();
  await a.send('go');
  const end = await a.turnEnd();
  assert.equal(end.status, 'failed', JSON.stringify(end));
  assert.match(end.error, /no such thing/);
  assert.equal(a.state, 'idle');
  const spent = w.bodies.length;
  w.over = 1;
  await new Promise((r) => setTimeout(r, 1_000));
  assert.equal(w.bodies.length, spent, 'nothing is asked after the end');
  const named = () => toldCut(w.bodies.at(-1));
  await a.send('what now');
  assert.equal((await a.turnEnd()).status, 'failed');
  assert.equal(named(), 1, 'the sub-agent is named as cut');
  assert.equal(w.children().get('a').state, 'unknown');
  await a.close();
  w.over = 2;
  for (let times = 0; times < 2; times += 1) {
    const b = await w.open();
    await b.send('and now');
    await completed(b);
    assert.equal(named(), 1, 'named once: the conversation holds it, though the turn it came with failed');
    await b.close();
  }
});

test('a sub-agent is sent a message by its name after a restart', { skip, timeout: 60_000 }, async (t) => {
  const w = await world(t, async (who, k, { text }) => {
    if (who !== MAIN) return { text: `child ${k}` };
    if (k === 0) return { tools: [spawn('a', { name: 'helper' })] };
    if (text.includes('again please') && !w.followed) return ((w.followed = true), send('helper'));
    return { text: 'main' };
  });
  const a = await w.open();
  await a.send('go');
  await completed(a);
  await a.close();
  const b = await w.open();
  await b.send('again please');
  await completed(b);
  assert.ok(w.bodies.some((one) => one.who === 'CHILD-a' && one.text.includes('go on please')), w.bodies.at(-1).text.slice(-900));
  await b.close();
});

test('a message goes to this session\'s own sub-agents alone, and none works outside its workspace', { skip, timeout: 60_000 }, async (t) => {
  const w = await world(t, async (_who, k) => [
    send('someone-else'),
    { tools: [spawn('a', { isolation: 'worktree', name: 'never-started' })] },
    { tools: [spawn('b', { subagent_type: 'no-such-type', name: 'also-not' })] },
    send('also-not'),
    { tool: { name: 'TaskStop', input: { task_id: 'other' } } },
  ][k] ?? { text: 'done' });
  const a = await w.open();
  await a.send('go');
  await completed(a);
  const { text } = w.bodies.at(-1);
  assert.match(text, /someone-else.{0,8} is not a sub-agent of this session/);
  assert.match(text, /own workspace/);
  assert.match(text, /also-not.{0,8} is not a sub-agent of this session/);
  assert.match(text, /No task found/);
  assert.equal(w.children().size, 0);
  await a.close();
});

test('with sub-agents off, none is offered', { skip, timeout: 60_000 }, async (t) => {
  const w = await world(t, async () => ({ text: 'done' }), { subagents: null });
  const a = await w.open();
  await a.send('go');
  await completed(a);
  assert.ok(!w.bodies.some(({ body }) => body.tools?.some(({ name }) => /^(Agent|Task|TaskStop|SendMessage)$/.test(name))));
  await a.close();
});

test('sub-agents need a route that books them', () => {
  for (const login of [{}, { token: async () => 'made-up' }]) assert.throws(() => claudeAgentAdapter({ model: MODEL, login, subagents: { maxThreads: 1, maxDepth: 1 } }), /sub-agents need/);
});

test('with sub-agents, only the default list lets go of their tools', () => {
  assert.deepEqual(builtinsOff(false), CLAUDE_BUILTINS_OFF);
  assert.deepEqual(CLAUDE_BUILTINS_OFF.filter((name) => !builtinsOff(true).includes(name)).toSorted(), ['Agent', 'KillShell', 'SendMessage', 'Task', 'TaskStop']);
  assert.ok(AGENT_TOOLS.every((name) => !builtinsOff(true).includes(name)));
  assert.deepEqual(builtinsOff(true, ['SendMessage']).filter((name) => AGENT_TOOLS.includes(name)), ['SendMessage'], 'one turned off by name stays off');
});

test('a sub-agent that keeps sending a broken call is refused after five, the main conversation goes on, and its next task has five tries again', { skip, timeout: 60_000 }, async (t) => {
  const w = await world(t, async (who, k) => {
    if (who !== MAIN) return { tool: { name: 'mcp__hands__lookup', input: '{"q":"never' } };
    if (k === 0) return { tools: [spawn('a', { run_in_background: false })] };
    return k === 1 ? send(w.children().get('a').id) : { text: 'main done' };
  });
  const session = await w.open();
  await session.send('go');
  const ended = await session.turnEnd();
  assert.equal(ended.status, 'completed', JSON.stringify(ended));
  const child = w.children().get('a').id;
  await new Promise((r) => setTimeout(r, 3_000));
  assert.equal(w.bodies.filter(({ who }) => who !== MAIN).length, 10, 'five for each task, and none after a refusal');
  assert.equal(w.asked.filter((id) => id === child).length, 10, 'and as many booked');
  assert.equal(w.asked.filter((id) => id === undefined).length, w.bodies.filter(({ who }) => who === MAIN).length, 'each of the main one\'s is sent and booked once');
  assert.deepEqual(w.ran, []);
  await session.close();
});

test('a main conversation that keeps sending a broken call ends its turn after five, a message waiting then is taken once, and the next one has five tries again', { skip, timeout: 60_000 }, async (t) => {
  const w = await world(t, async (_who, k) => {
    if (w.waiting && k === 9) await w.waiting();
    return { tool: { name: 'mcp__hands__lookup', input: '{"q":"never' } };
  });
  const session = await w.open();
  const failed = async (count) => {
    const end = await session.turnEnd();
    assert.equal(end.status, 'failed', JSON.stringify(end));
    assert.ok(end.error.includes(BROKEN_CALLS), end.error);
    await new Promise((r) => setTimeout(r, 1_000));
    assert.deepEqual([w.bodies.length, w.asked.length], [count, count], 'five sent and booked for each message, and none after the refusal');
  };
  await session.send('go');
  await failed(5);
  w.waiting = () => session.steer('a waiting message', 'steer-1');
  await session.send('again');
  await failed(15);
  assert.equal(JSON.stringify(w.bodies.at(-1).body).split('a waiting message').length - 1, 1, 'the waiting message is there once');
  assert.deepEqual(w.ran, []);
  await session.close();
});

test('reopened without sub-agents, the recovery note reports a background or foreground call once', { skip, timeout: 120_000 }, async (t) => {
  for (const background of [true, false]) {
    const w = await world(t, async (who, k) => {
      if (who !== MAIN) return lookupBy('pay');
      return k === 0 ? { tools: [spawn('a', { run_in_background: background })] } : { text: 'main rests' };
    }, { call: (_, { signal }) => new Promise((_, no) => signal.addEventListener('abort', () => no(signal.reason), { once: true })) });
    const stop = new AbortController();
    const a = await w.open(stop.signal);
    await a.send('go');
    await until(() => w.ran.length === 1);
    stop.abort();
    await a.turnEnd().catch(() => undefined);
    await a.close();
    const off = await world(t, async () => ({ text: 'done' }), { subagents: false });
    off.store = w.store;
    const b = await off.open();
    await b.recover();
    await completed(b);
    assert.match(off.bodies[0].text, /lookup, call .*?interrupted.*?may have taken effect/);
    assert.equal(off.bodies.at(-1).text.split('lookup, call ').length, 2);
    assert.deepEqual([...w.ran, ...off.ran], ['pay']);
    await b.close();
  }
});

function terminal(session) {
  const frames = [];
  const client = session.attach({ send: (frame) => void frames.push(frame) }, { submit: async () => {}, interrupt: async () => {} });
  return { client, frames, notices: () => frames.filter((f) => f.message?.level === 'notice').map((f) => f.message.content) };
}

for (const background of [true, false]) {
  test(`a terminal hears an agent finish only in the background (background ${background})`, { skip, timeout: 60_000 }, async (t) => {
    const w = await world(t, (who, k) => who === MAIN && k === 0 ? { tools: [spawn('a', { run_in_background: background })] } : { text: 'done' });
    const session = await w.open();
    const one = terminal(session);
    await session.send('go');
    await completed(session);
    assert.equal(w.children().get('a').failed, false);
    assert.deepEqual(one.notices(), background ? ['The agent "a" has finished.'] : []);
  });
}

test('a terminal stops one background agent with a call open and the main conversation continues', { skip, timeout: 60_000 }, async (t) => {
  const idle = () => w.children().get('a')?.state === 'idle';
  const w = await world(t, async (who, k) => {
    if (who !== MAIN) return { tools: ['one', 'two'].map((q) => lookupBy(q).tool) };
    if (k === 0) return { tools: [spawn('a', { run_in_background: true })] };
    await until(idle);
    return { text: 'main continues' };
  }, { call: async () => (await until(idle), 'found') });
  const session = await w.open();
  const one = terminal(session);
  await session.send('go');
  await until(() => w.ran.length > 0);
  const { id } = w.children().get('a');
  one.client.receive({ event: { type: 'control_request', request_id: 'stop', request: { subtype: 'stop_task', task_id: id } } });
  const response = () => one.frames.find((f) => f.message?.response?.request_id === 'stop')?.message.response;
  await until(response);
  assert.equal(response().subtype, 'success', JSON.stringify(response()));
  await completed(session);
  assert.deepEqual(w.ran, ['one']);
  assert.equal(w.children().get('a').failed, true);
  assert.ok(w.events.some((e) => e.conversation === id && e.type === 'tool_end'));
  assert.ok(w.events.some((e) => !e.conversation && e.delta === 'main continues'));
  assert.deepEqual(one.notices(), ['The agent "a" was stopped.']);
});

const stopOf = (one, id) => one.client.receive({ event: { type: 'control_request', request_id: 'stop', request: { subtype: 'stop_task', task_id: id } } });

// A tool that `nests` runs others' calls (tools_call, codemode); its own end is written differently from a plain tool's.
for (const nests of [false, true]) {
  test(`stopping one sub-agent ends its open ${nests ? 'script' : 'call'} and no other one's, nor the turn`, { skip, timeout: 60_000 }, async (t) => {
    const ended = [];
    const w = await world(t, (who, k) => {
      if (who !== MAIN) return k === 0 ? lookupBy(who === 'CHILD-a' ? 'a1' : 'b1') : { text: 'done' };
      return k === 0 ? { tools: ['a', 'b'].map((name) => spawn(name, { run_in_background: true })) } : { text: 'main' };
    }, { ...(nests ? { nests, replay: 'safe' } : {}), call: async ({ q }, { signal }) => {
      signal.addEventListener('abort', () => ended.push(q), { once: true });
      // It ends by its signal alone.
      if (q === 'a1') await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      if (q === 'b1') await until(() => ended.length > 0).then(() => new Promise((r) => setTimeout(r, 300)));
      return 'found';
    } });
    const session = await w.open();
    const one = terminal(session);
    await session.send('go');
    await until(() => w.ran.includes('a1') && w.ran.includes('b1'));
    stopOf(one, w.children().get('a').id);
    await completed(session);
    assert.deepEqual(ended, ['a1']);
    assert.equal(w.bodies.filter((one) => one.who === 'CHILD-b').length, 2, 'the other one has its answer and goes on');
    assert.deepEqual(one.notices().toSorted(), ['The agent "a" was stopped.', 'The agent "b" has finished.']);
  });
}

for (const late of [false, true]) {
  test(`a sub-agent stopped while its call waits at the gate holds up no turn, and a yes ${late ? 'that comes then' : 'at a later claim'} runs nothing`, { skip, timeout: 60_000 }, async (t) => {
    let allow;
    const w = await world(t, (who, k) => (who !== MAIN ? lookupBy('a1') : k === 0 ? { tools: [spawn('a', { run_in_background: true })] } : { text: 'main' }), {
      gate: async ({ conversation }) => (!conversation ? 'allow' : late ? new Promise((resolve) => { allow = () => resolve('allow'); }) : { park: true }),
    });
    const session = await w.open();
    const one = terminal(session);
    await session.send('go');
    await until(() => w.gated.some((call) => call.conversation));
    stopOf(one, w.children().get('a').id);
    await until(() => one.notices().includes('The agent "a" was stopped.'));
    allow?.();
    await completed(session);
    await session.close();
    const later = await w.open(undefined, async () => 'allow');
    await later.send('go on');
    await completed(later);
    assert.deepEqual(w.ran, []);
  });
}

test('a background failure reported twice gives one notice, and a foreground stop gives none', () => {
  const notices = [];
  const children = new Children({
    ctx: { live: () => {} }, journal: { records: () => [], append: () => {} }, open: () => 'talk',
    attach: { said: (words) => notices.push(words) },
  });
  const task = (subtype, more) => children.observe({ type: 'system', subtype, task_id: 'a', run_id: 'r1', ...more });
  task('task_started', { task_type: 'local_agent', is_backgrounded: true });
  task('task_updated', { patch: { status: 'failed' } });
  task('task_notification', { status: 'failed' });
  task('task_started', { task_type: 'local_agent', run_id: 'r2' });
  task('task_notification', { run_id: 'r2', status: 'stopped' });
  assert.deepEqual(notices, ['The agent "a" failed.']);
});
