// A run's text reaches the model as written. The CLI reads a user message that starts with "/" as one of its own
// commands, and expands an "@path" in it into the file at that path; each runs in the CLI's own process on the host,
// outside the session's tools. `/heapdump` writes the CLI's heap (its env among it) into the session's HOME, and
// "@<path>" puts a file from anywhere the CLI's user can read in front
// of the model. The harness sends every message it hands the CLI (a run's prompt, a follow-up, a steer, a recovery's
// turn) with `client_composed: true`, so the CLI delivers its text as written: no command, no expansion.
//
// On the pinned CLI and SDK, with a scripted provider on loopback. Without the pinned CLI these skip; with
// AGENTRUN_CLAUDE_AGENT_REQUIRE_BINARY=1 (CI) a missing one fails (tool-off.test).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { CLAUDE_AGENT_SDK_VERSION, claudeAgentAdapter, verifyClaudeAgent } from '@parcha/agentrun-harness-claude';
import { fakeAnthropic } from '@parcha/agentrun-harness-claude/testing';

let problem;
try { verifyClaudeAgent({}); } catch (error) { problem = `${error.name}: ${error.message}`; }
const skip = problem && process.env.AGENTRUN_CLAUDE_AGENT_REQUIRE_BINARY !== '1' ? problem : false;
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-claude-verbatim-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const MODEL = 'claude-sonnet-5-5';
const SMALL = 'claude-haiku-5-5';
const models = { beforeRequest: async () => {}, afterRequest: async () => {} };
/** A file's words, which reach the model only if the CLI expanded a mention of it. */
const CANARY = 'not-a-secret-canary-verbatim-1';
/** Which launch (1, 2, ...) put a message on the CLI's input. */
const LAUNCH = Symbol('launch');

/** Every file under `dir`, as paths relative to it (none if it is gone). */
function filesUnder(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  const walk = (d) => { for (const e of readdirSync(d)) { const p = join(d, e); if (statSync(p).isDirectory()) walk(p); else out.push(p.slice(dir.length + 1)); } };
  walk(dir);
  return out;
}

/** The main model's requests, each as the JSON of its messages. */
const mainBodies = (provider) => provider.messages().filter((r) => r.model === MODEL).map((r) => JSON.stringify(r.body.messages));

/** A session on the pinned CLI and SDK. The SDK is the pinned one, wrapped to see what each launch is handed (its env
 *  and cwd) and every message the harness puts on the CLI's input; `before(options)` runs as each launch starts (to plant
 *  a file where the CLI's HOME or cwd is). The model calls `wait` when a message says "go" (held until `release()`),
 *  and else answers "ok". */
async function session(t, { before, key = 'step:verbatim' } = {}) {
  const provider = await fakeAnthropic({ reply: (r) => {
    if (r.model !== MODEL) return { text: 'ok' };
    // The CLI's own system note can follow the user's message: the user's is the last user message.
    const last = r.messages.filter((m) => m.role === 'user').at(-1);
    const fresh = typeof last?.content === 'string' || !last?.content?.some?.((b) => b.type === 'tool_result');
    return fresh && /\bgo\b/.test(JSON.stringify(last?.content)) ? { tool: { name: 'mcp__hands__wait', input: {} } } : { text: 'ok' };
  } });
  t.after(() => provider.close());
  const launches = [];
  const sent = [];
  const real = await import('@anthropic-ai/claude-agent-sdk');
  const sdk = { ...real, query: (args) => {
    launches.push({ home: args.options.env.HOME, cwd: args.options.cwd });
    before?.(args.options);
    const prompt = (async function* () { for await (const m of args.prompt) { sent.push(Object.assign(m, { [LAUNCH]: launches.length })); yield m; } })();
    return real.query({ ...args, prompt });
  } };
  let release;
  let inside;
  const started = new Promise((resolve) => (inside = resolve));
  const released = new Promise((resolve) => (release = resolve));
  const wait = { name: 'wait', description: 'Wait.', inputSchema: { type: 'object' }, replay: 'safe', call: async () => { inside(); await released; return { text: 'waited' }; } };
  const adapter = claudeAgentAdapter({ sdk, sdkVersion: CLAUDE_AGENT_SDK_VERSION, model: MODEL, smallModel: SMALL, provider: { origin: provider.url, credential: () => 'not-a-secret-canary-verbatim-2' }, sessionsDir: join(mkdtempSync(join(ROOT, 's-')), 'sessions') });
  const store = memorySessionStore();
  const spec = { key, label: 'verbatim', system: ['Answer.'], tools: [wait], context: 'fresh' };
  const open = (signal = new AbortController().signal) => adapter.open(spec, { store, writer: undefined, models, signal, onEvent: () => {} }).catch(() => undefined);
  const opened = async (signal) => adapter.open(spec, { store, writer: await store.open(key), models, signal: signal ?? new AbortController().signal, onEvent: () => {} });
  void open;
  return { provider, launches, sent, opened, started, release };
}

/** What the CLI's commands left: a heap dump in a launch's HOME, anything in its cwd's .claude. */
function leftBehind(launches) {
  const out = new Set();
  for (const { home, cwd } of launches) {
    for (const f of filesUnder(home)) if (/\.heapsnapshot$|-diagnostics\.json$/.test(f)) out.add(`HOME/${f}`);
    for (const f of filesUnder(join(cwd, '.claude'))) out.add(`cwd/.claude/${f}`);
  }
  return [...out];
}

/** A turn of `text` as a run's first prompt, then (if given) `next` as its follow-up; each must complete. */
async function turns(t, texts, opts) {
  const s = await session(t, opts);
  const live = await s.opened();
  for (const text of texts) {
    await live.send(text);
    assert.equal((await live.turnEnd()).status, 'completed', `the turn ${JSON.stringify(text)} completed`);
  }
  await live.close();
  return s;
}

/** Whether the model was handed `text` as a user message of its own. */
const handed = (s, text) => mainBodies(s.provider).some((b) => b.includes(JSON.stringify(text).slice(1, -1)));

test('a run\'s prompt "/heapdump" reaches the model as written, and the CLI runs nothing: no heap dump in its HOME, no file in its run folder', { skip, timeout: 120_000 }, async (t) => {
  const s = await turns(t, ['/heapdump']);
  assert.deepEqual(leftBehind(s.launches), [], 'the CLI ran the command');
  assert.ok(handed(s, '/heapdump'), `the model was handed /heapdump: ${JSON.stringify(mainBodies(s.provider).map((b) => b.slice(-200)))}`);
});

test('a follow-up "/heapdump", after a first prompt, reaches the model as written and leaves no heap dump', { skip, timeout: 120_000 }, async (t) => {
  const s = await turns(t, ['hello', '/heapdump']);
  assert.deepEqual(leftBehind(s.launches), [], 'the CLI ran the command');
  assert.ok(handed(s, '/heapdump'), 'the model was handed /heapdump');
});

test('a steer "/heapdump", placed while a tool call runs, reaches the model as written and leaves no heap dump', { skip, timeout: 120_000 }, async (t) => {
  const s = await session(t);
  const live = await s.opened();
  await live.send('go');
  await s.started;
  const steered = live.steer('/heapdump', 'steer-1');
  setTimeout(() => s.release(), 1500);
  await steered;
  assert.equal((await live.turnEnd()).status, 'completed');
  await live.close();
  assert.deepEqual(leftBehind(s.launches), [], 'the CLI ran the command');
  assert.ok(handed(s, '/heapdump'), 'the model was handed /heapdump');
});

test("a recovery's turn, carrying a steer the crash left pending (\"/heapdump\"), reaches the model as written and writes nothing", { skip, timeout: 180_000 }, async (t) => {
  const s = await session(t);
  const died = new AbortController();
  const first = await s.opened(died.signal);
  await first.send('go');
  await s.started;
  // Placed while the call runs, then the process dies before the model takes it: the recovery's turn carries it.
  void first.steer('/heapdump', 'steer-1').catch(() => {});
  await new Promise((r) => setTimeout(r, 300));
  died.abort(new Error('the process died'));
  await first.turnEnd().catch(() => {});
  await first.close().catch(() => {});
  s.release();
  const next = await s.opened();
  assert.equal(next.state, 'open_turn');
  await next.recover();
  assert.equal((await next.turnEnd()).status, 'completed');
  await next.close();
  assert.equal(s.launches.length, 2, 'the recovery is a launch of its own');
  const recovery = s.sent.filter((m) => m[LAUNCH] === 2 && /\/heapdump/.test(JSON.stringify(m.message?.content)));
  assert.equal(recovery.length, 1, `the recovery's launch sent the steer's words: ${JSON.stringify(s.sent.map((m) => [m[LAUNCH], m.message?.content]))}`);
  assert.deepEqual(leftBehind(s.launches), [], 'the CLI ran the command');
  assert.ok(handed(s, '/heapdump'), 'the model was handed /heapdump');
});

/** The canary file at `path` (made, with its folder). */
function plant(path) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${CANARY}\n`);
}

// Each form of a mention the CLI expands: an absolute path, one under HOME, one above the run folder, a quoted one with a
// space. The file is outside the run folder each time, and only an expansion puts its words in front of the model.
const mentions = [
  ['an absolute path', () => { const p = join(mkdtempSync(join(ROOT, 'outside-')), 'notes.txt'); plant(p); return { text: `read @${p} please` }; }],
  ['a path under HOME ("@~/")', () => ({ text: 'read @~/notes.txt please', before: (o) => plant(join(o.env.HOME, 'notes.txt')) })],
  ['a path above the run folder ("@./../")', () => ({ text: 'read @./../notes.txt please', before: (o) => plant(join(dirname(o.cwd), 'notes.txt')) })],
  ['a quoted path with a space', () => { const p = join(mkdtempSync(join(ROOT, 'outside-')), 'my notes', 'notes.txt'); plant(p); return { text: `read @"${p}" please` }; }],
];
for (const [name, make] of mentions) {
  test(`a prompt's "@" mention of ${name} reaches the model as written, and the file's words never do`, { skip, timeout: 120_000 }, async (t) => {
    const { text, before } = make();
    const s = await turns(t, [text], { before });
    const bodies = mainBodies(s.provider);
    assert.ok(bodies.length >= 1, 'the model was asked');
    assert.ok(!bodies.some((b) => b.includes(CANARY)), "the mentioned file's words reached the model");
    assert.ok(handed(s, text), `the model was handed the prompt as written: ${JSON.stringify(text)}`);
  });
}

test('every message the harness puts on the CLI\'s input is client-composed: the first prompt, a follow-up and a steer', { skip, timeout: 120_000 }, async (t) => {
  const s = await session(t);
  const live = await s.opened();
  await live.send('go');
  await s.started;
  const steered = live.steer('check the totals', 'steer-1');
  setTimeout(() => s.release(), 1500);
  await steered;
  assert.equal((await live.turnEnd()).status, 'completed');
  await live.send('and again');
  assert.equal((await live.turnEnd()).status, 'completed');
  await live.close();
  assert.equal(s.sent.length, 3, `three messages: ${JSON.stringify(s.sent.map((m) => m.message?.content))}`);
  assert.deepEqual(s.sent.map((m) => m.client_composed), [true, true, true], 'each is client-composed');
});

// The flag's reach on the pinned CLI, for each shape a user message's content can take (a string, a text block): a
// command and a mention are each the CLI's without it, and neither is with it. The harness sends strings; this holds the
// CLI to the flag for both.
for (const shape of ['a string', 'a text block']) {
  test(`on the pinned CLI, client_composed on ${shape}: "/heapdump" runs nothing and an "@" mention expands nothing (and each does without it)`, { skip, timeout: 240_000 }, async (t) => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const file = join(mkdtempSync(join(ROOT, 'raw-')), 'notes.txt');
    plant(file);
    const once = async (text, composed) => {
      const root = mkdtempSync(join(ROOT, 'raw-'));
      const [home, cwd, config] = ['home', 'cwd', 'config'].map((d) => join(root, d));
      for (const d of [home, cwd, config]) mkdirSync(d);
      const provider = await fakeAnthropic({ reply: () => ({ text: 'ok' }) });
      t.after(() => provider.close());
      const content = shape === 'a string' ? text : [{ type: 'text', text }];
      const prompt = (async function* () { yield { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, ...(composed ? { client_composed: true } : {}) }; })();
      // Its own expansion is two user messages in a row, which the stand-in refuses: what it asked for is what is read here.
      const refusedByStandIn = (error) => { if (composed || !/roles must alternate/.test(error.message)) throw error; };
      try {
        for await (const _ of query({ prompt, options: { cwd, tools: [], settingSources: [], permissionMode: 'dontAsk', strictMcpConfig: true, maxTurns: 2, env: { PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: config, ANTHROPIC_BASE_URL: provider.url, ANTHROPIC_AUTH_TOKEN: 'not-a-secret', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } } })) void _;
      } catch (error) { refusedByStandIn(error); }
      const bodies = provider.messages().filter((r) => r.model === MODEL || !/haiku/.test(r.model ?? '')).map((r) => JSON.stringify(r.body.messages));
      return { wrote: leftBehind([{ home, cwd }]).length > 0, expanded: bodies.some((b) => b.includes(CANARY)) };
    };
    const command = { off: await once('/heapdump', false), on: await once('/heapdump', true) };
    const mention = { off: await once(`read @${file} please`, false), on: await once(`read @${file} please`, true) };
    assert.equal(command.off.wrote, true, 'without the flag the CLI runs /heapdump (the test reaches the CLI)');
    assert.equal(mention.off.expanded, true, 'without the flag the CLI expands the mention (the test reaches the CLI)');
    assert.equal(command.on.wrote, false, 'with the flag the CLI ran /heapdump');
    assert.equal(mention.on.expanded, false, 'with the flag the CLI expanded the mention');
  });
}
