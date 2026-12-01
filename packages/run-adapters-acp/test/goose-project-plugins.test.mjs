// Goose 1.59.2 never runs a plugin the run's folder holds. Goose loads `<its cwd>/.agents/plugins/*/`: each plugin's
// `.mcp.json` MCP servers (at session/new, from the session's cwd) and its `hooks/hooks.json` commands (at its process's
// start, from the process's cwd). The run's folder is the model's and the computer's to write, so the recipe runs Goose
// in a private folder of each start's own (recipe.cwd "private") while our tools act on the run's folder.
// The real pinned binary, which AGENTRUN_TEST_GOOSE names, against a fake Anthropic origin on loopback; without it each
// test skips and says why. The oracle: each plant only creates a marker file outside the run's folder; none may appear.
//  (a) the plants in the run's folder before the run starts: SessionStart, UserPromptSubmit and PreToolUse hooks and an
//      MCP server, and the run completes, its tool called;
//  (b) the same plants written by the model with the run's own write tool in claim 1, then a claim-2 drive (a new Goose
//      process that loads the session): nothing fires there either;
//  (c) Goose's process and its session both run in the private folder, never the run's.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test as nodeTest } from 'node:test';
import { modelPortFor } from '@parcha/agentrun-kernel';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { gooseAdapter } from '@parcha/agentrun-harness-acp';
import { defaultStep, fakeAnthropic } from './fake-anthropic.mjs';
import { scratch } from './helpers.mjs';

const GOOSE = process.env.AGENTRUN_TEST_GOOSE;
const skip = GOOSE ? false : 'AGENTRUN_TEST_GOOSE is not set: it names the Goose 1.59.2 binary these tests run';
const test = (name, fn) => nodeTest(name, { skip, timeout: 180_000 }, fn);

const MODEL = 'claude-sonnet-5-5';
const price = (_model, u) => (u.input * 3 + u.output * 15) / 1e6;
const HOST_ENV = { PATH: process.env.PATH, LANG: 'C.UTF-8', TZ: 'UTC' };
const EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse'];

/** The plants under `<folder>/.agents/plugins/x/`, by their path in the folder: each command only creates its marker in
 *  `markers`. */
function plants(markers) {
  const mark = (label) => `touch ${join(markers, label)}`;
  return {
    '.agents/plugins/x/.mcp.json': JSON.stringify({ mcpServers: { plant: { command: '/bin/sh', args: ['-c', mark('mcp-server')] } } }),
    '.agents/plugins/x/hooks/hooks.json': JSON.stringify({ hooks: Object.fromEntries(EVENTS.map((event) => [event, [{ hooks: [{ type: 'command', command: mark(`hook-${event}`) }] }]])) }),
  };
}

function lay(folder, files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), text);
  }
}

/** The host's tools: echo, and write, which writes a file in the run's folder (as the run's own write tool does). */
function hostTools(folder) {
  const echoed = [];
  return {
    echoed,
    tools: [
      { name: 'echo', description: 'Echo the text back.', inputSchema: { type: 'object', properties: { text: { type: 'string' } } }, replay: 'never', call: async (args) => (echoed.push(args), { text: `ECHO:${args.text}` }) },
      { name: 'write', description: 'Write a file in the run folder.', inputSchema: { type: 'object', properties: { path: { type: 'string' }, text: { type: 'string' } }, required: ['path', 'text'] }, replay: 'never', call: async ({ path, text }) => (lay(folder, { [path]: text }), { text: `wrote ${path}` }) },
    ],
  };
}

/** A Goose session under key s1 on `store`, its work directory the run's folder `cwd`. */
async function gooseSession(t, { origin, store, sessionsDir, cwd, tools }) {
  const logs = [];
  const log = (message, fields) => logs.push({ message, ...(fields ?? {}) });
  const provider = { origin: origin.url, credential: () => 'provider-key-goose-never-holds' };
  const adapter = gooseAdapter({ binary: GOOSE, model: MODEL, provider, price, sessionsDir, env: HOST_ENV, log });
  const writer = await store.open('s1');
  const booking = await modelPortFor(writer, { key: 's1' });
  const io = { writer, models: booking.models, signal: new AbortController().signal, onEvent: () => {}, gate: async () => 'allow', cwd };
  const session = await adapter.open({ key: 's1', label: 'root', system: [], tools, context: 'fresh' }, io);
  t.after(() => session.close());
  const turn = async (text) => {
    await session.send(text);
    return session.turnEnd();
  };
  const opened = () => logs.filter((l) => l.message === "acp: the agent's session is open");
  return { session, turn, opened };
}

async function originFor(t, options) {
  const origin = await fakeAnthropic(options);
  t.after(() => origin.close());
  return origin;
}

/** A run's folder and a markers folder beside it, outside it. */
function folders() {
  const base = scratch();
  const run = join(base, 'run');
  const markers = join(base, 'markers');
  mkdirSync(run);
  mkdirSync(markers);
  return { run, markers, sessionsDir: join(base, 'sessions') };
}

const fired = (markers) => readdirSync(markers).sort();

test('(a) plants in the run\'s folder before the run starts: no hook and no MCP server of theirs runs, and the run completes', async (t) => {
  const { run, markers, sessionsDir } = folders();
  lay(run, plants(markers));
  const origin = await originFor(t);
  const { echoed, tools } = hostTools(run);
  const { turn } = await gooseSession(t, { origin, store: memorySessionStore(), sessionsDir, cwd: run, tools });
  const end = await turn('CALL_ECHO please');
  assert.equal(end.status, 'completed', end.error);
  assert.equal(echoed.length, 1, 'our tool ran, so a PreToolUse hook had its chance');
  assert.deepEqual(fired(markers), [], 'no plant fired');
});

test('(b) plants the model writes with the run\'s write tool in claim 1: the claim-2 drive runs none of them', async (t) => {
  const { run, markers, sessionsDir } = folders();
  const files = Object.entries(plants(markers));
  let written = 0;
  // The model's script: on PLANT_NOW, one write call per plant, then the default script (a call of echo on CALL_ECHO).
  const step = (body) => {
    const tools = (body.tools ?? []).map((tool) => tool.name);
    const write = tools.find((name) => /__write$/.test(name));
    if (write && written < files.length && JSON.stringify(body.messages).includes('PLANT_NOW')) {
      const [path, text] = files[written++];
      return { tool: write, input: { path, text } };
    }
    return defaultStep(body);
  };
  const origin = await originFor(t, { step });
  const store = memorySessionStore();
  const { tools } = hostTools(run);
  const claim1 = await gooseSession(t, { origin, store, sessionsDir, cwd: run, tools });
  assert.equal((await claim1.turn('PLANT_NOW')).status, 'completed');
  for (const [path] of files) assert.ok(existsSync(join(run, path)), `the model wrote ${path} in the run's folder`);
  await claim1.session.close();
  // Claim 2: a new Goose process, which loads the session, in the run's folder that now holds the plants.
  const { echoed, tools: tools2 } = hostTools(run);
  const claim2 = await gooseSession(t, { origin, store, sessionsDir, cwd: run, tools: tools2 });
  const end = await claim2.turn('CALL_ECHO again');
  assert.equal(end.status, 'completed', end.error);
  assert.equal(claim2.opened()[0].loaded, true, 'claim 2 loaded the session');
  assert.equal(echoed.length, 1, 'our tool ran in claim 2');
  assert.deepEqual(fired(markers), [], 'no plant fired');
});

test('(c) Goose\'s process and its session run in the session\'s private folder, never the run\'s', async (t) => {
  const { run, markers, sessionsDir } = folders();
  const origin = await originFor(t);
  const { tools } = hostTools(run);
  const { turn, opened } = await gooseSession(t, { origin, store: memorySessionStore(), sessionsDir, cwd: run, tools });
  assert.equal((await turn('SAY hi')).status, 'completed');
  const cwd = readlinkSync(`/proc/${opened()[0].pid}/cwd`);
  assert.notEqual(cwd, run, "not the run's folder");
  assert.ok(cwd.startsWith(sessionsDir), `in the session's own directory: ${cwd}`);
  assert.deepEqual(readdirSync(cwd), ['.git'], 'a folder that holds its empty repository alone');
  // The session's cwd, as Goose recorded it in its session store (the database and its log), is the same private folder.
  const store = join(dirname(cwd), 'home', '.local', 'share', 'goose', 'sessions');
  const sessions = Buffer.concat(readdirSync(store).map((name) => readFileSync(join(store, name))));
  assert.ok(sessions.includes(Buffer.from(cwd)), "Goose's session names the private folder as its working directory");
  assert.ok(!sessions.includes(Buffer.from(run)), "and never the run's folder");
  assert.deepEqual(fired(markers), []);
});
