// Grok Build 2.0.25 itself as an AgentRun harness: the pinned binary and runtime as installGrok lays them, the shipped
// recipe and Grok's proxy, on the kernel's booking, against a fake Messages origin on loopback (test/fake-anthropic.mjs).
// No real model, no spend. The install is the folder AGENTRUN_TEST_GROK names (`grok` and `runtime/`, as installGrok
// lays them), and nothing else; without it every test here skips and says why. Run it with no network, loopback up:
//   unshare -rn sh -c 'ip link set lo up && AGENTRUN_TEST_GROK=<install> node --test test/grok-binary.test.mjs'
// What it proves, over one turn with one call of our tool:
//  - the model is offered GetMcpTools and CallMcpTool alone, and Grok's side calls never reach the origin;
//  - the call reaches our tool through CallMcpTool, our MCP server and the title tie, once;
//  - every process Grok starts is one of its helpers: the watch stays quiet, the turn completes;
//  - the proxy admits Grok's agent host, the process that sends its requests, and each request it forwards is booked;
//  - once the session closes, no process of Grok's is left, its supervisor's own group included.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test as nodeTest } from 'node:test';
import { modelPortFor } from '@parcha/agentrun-kernel';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { ACP_CODES, GROK_MCP_TOOLS, grokAdapter } from '@parcha/agentrun-harness-acp';
import { fakeAnthropic } from './fake-anthropic.mjs';
import { scratch, until } from './helpers.mjs';

const INSTALL = process.env.AGENTRUN_TEST_GROK;
const skip = INSTALL ? false : 'AGENTRUN_TEST_GROK is not set: it names the Grok Build 2.0.25 install these tests run';
const test = (name, fn) => nodeTest(name, { skip, timeout: 180_000 }, fn);

const MODEL = 'grok-4.7';
const PROVIDER_KEY = 'provider-key-grok-never-holds';
const price = (_model, u) => (u.input * 3 + u.output * 15) / 1e6;

/** The model's step: a call of our echo tool through CallMcpTool on the server Grok names in its first message, then,
 *  once its result is in, words. */
function step(body) {
  const last = body.messages.at(-1);
  if (Array.isArray(last?.content) && last.content.some((b) => b.type === 'tool_result')) return { text: `SEEN ${JSON.stringify(last.content.find((b) => b.type === 'tool_result').content).slice(0, 80)}` };
  const server = /<mcp_meta_tool_server name="([^"]+)" tools="[^"]*echo/.exec(JSON.stringify(body.messages).replaceAll('\\"', '"'))?.[1];
  return server ? { tool: 'CallMcpTool', input: { server, toolName: 'echo', description: 'Echo the text', arguments: { text: 'hello from the fake model' } } } : { text: 'NO_SERVER_NAMED' };
}

/** The pids of Grok's processes now: those whose arguments name the install, and its supervisor. */
function grokProcesses() {
  const found = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    let argv;
    try {
      argv = readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0');
    } catch {
      continue;
    }
    if (argv.some((a) => a.startsWith(INSTALL)) || argv[3] === 'grok-agent-host-supervisor') found.push(Number(name));
  }
  return found.filter((pid) => pid !== process.pid);
}

test('one turn with one call of our tool: offered our two MCP tools alone, called once through the tie, the watch quiet, every request booked, nothing left after', async (t) => {
  const origin = await fakeAnthropic({ step });
  t.after(() => origin.close());
  const logs = [];
  const log = (message, fields) => logs.push({ message, ...(fields ?? {}) });
  const calls = [];
  const echo = { name: 'echo', description: 'Echo the text back.', inputSchema: { type: 'object', properties: { text: { type: 'string' } } }, replay: 'never', call: async (args) => (calls.push(args), { text: `ECHO:${args.text}` }) };
  const adapter = grokAdapter({ binary: join(INSTALL, 'grok'), runtime: join(INSTALL, 'runtime'), model: MODEL, provider: { origin: origin.url, credential: () => PROVIDER_KEY }, price, sessionsDir: join(scratch(), 'sessions'), env: { PATH: process.env.PATH, LANG: 'C.UTF-8' }, log });
  const writer = await memorySessionStore().open('s1');
  const ends = [];
  const booking = await modelPortFor(writer, { key: 's1', onEvent: (event) => { if (event.type === 'request_end') ends.push(event); } });
  const events = [];
  const session = await adapter.open({ key: 's1', label: 'root', system: [], tools: [echo], context: 'fresh' }, { writer, models: booking.models, signal: new AbortController().signal, onEvent: (event) => events.push(event), gate: async () => 'allow' });
  let closed = false;
  t.after(() => (closed ? undefined : session.close()));
  await session.send('CALL_ECHO please');
  const end = await session.turnEnd();
  t.diagnostic(`logs: ${JSON.stringify(logs.filter((l) => /refus|trip|own|helper|peer/i.test(l.message))).slice(0, 2000)}`);
  assert.equal(end.status, 'completed', end.error);
  assert.deepEqual(calls, [{ text: 'hello from the fake model' }], 'our tool ran once, with the model\'s arguments');
  const asked = origin.messages();
  assert.equal(asked.length, 2, 'the call and the answer after its result; the side calls never reach the origin');
  for (const request of asked) {
    assert.deepEqual(request.body.tools.map((tool) => tool.name), GROK_MCP_TOOLS);
    assert.equal(request.body.model, MODEL);
    assert.equal(request.headers['x-api-key'], PROVIDER_KEY);
  }
  assert.match(JSON.stringify(asked[1].body.messages), /ECHO:hello from the fake model/);
  assert.equal(ends.length, asked.length, 'each forwarded request booked once');
  assert.ok(!logs.some((l) => String(l.code ?? l.message).includes(ACP_CODES.ownToolRan)), 'the watch stayed quiet');
  assert.ok(!logs.some((l) => /peer|would_refuse/.test(l.message)), 'the proxy admitted the agent host');
  const opened = logs.find((l) => l.message === "acp: the agent's session is open");
  assert.ok(opened, 'the session opened');
  await session.close();
  closed = true;
  await until(() => grokProcesses().length === 0, 'no process of Grok\'s left', 10_000);
});
