// The session machine's model proxy admits the session's key only from the processes the machine starts (the CLI) and
// their descendants (its tools). The key is in the CLI's environment, which another process of the same user can read;
// that process, with the right key, is refused, and the provider is never asked. No CLI: each caller is a node process
// (fixtures/peer-caller.cjs) asking the proxy as the CLI does. The provider is a fake fetch.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { localMachine } from '../dist/host/machine.js';
import { gatewayHandler } from '../dist/host/process.js';

const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-claude-peer-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const CALLER = fileURLToPath(new URL('./fixtures/peer-caller.cjs', import.meta.url));
const skip = (() => {
  try {
    readFileSync('/proc/self/net/tcp', 'utf8');
    return false;
  } catch {
    return 'reads Linux /proc';
  }
})();

async function machineFor(t) {
  const forwarded = [];
  const acquire = localMachine({ dir: mkdtempSync(join(ROOT, 'm-')), proxy: {
    hooks: { beforeRequest: async () => {}, afterRequest: async () => {} },
    tools: [],
    fetch: async () => {
      forwarded.push(1);
      return new Response(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], model: 'claude-main', usage: { input_tokens: 3, output_tokens: 1 } } })}\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  } });
  const handler = gatewayHandler({ routes: [], models: { model: 'claude-main' }, credential: () => 'fake', target: 'https://provider.invalid' });
  const machine = await acquire({ ctx: { runId: 'r-peer', halt: () => {}, signal: new AbortController().signal }, model: handler });
  t.after(() => machine.close());
  return { machine, forwarded };
}

/** Reads what `child` prints once it has asked, after `go`. */
function answerOf(child) {
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => (out += chunk));
  child.stdin.end('go\n');
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', () => resolve(out.trim()));
  });
}

/** A caller the machine starts, as it starts the CLI. */
const viaMachine = async (machine, depth = 0) => answerOf((await machine.spawn({ command: process.execPath, args: [CALLER, machine.modelUrl, machine.modelKey, String(depth)] })).child);
/** A caller of the same user the machine never started, holding the session's key. */
const outsider = (machine) => answerOf(spawn(process.execPath, [CALLER, machine.modelUrl, machine.modelKey, '0'], { stdio: ['pipe', 'pipe', 'inherit'] }));

test("another process of the session's user, with the session's key, is refused by the machine's proxy, and the provider is never asked", { skip, timeout: 60_000 }, async (t) => {
  const { machine, forwarded } = await machineFor(t);
  assert.equal(await outsider(machine), '403', 'the right key, from a process the machine did not start');
  assert.equal(forwarded.length, 0, 'nothing reached the provider');
});

test("the process the machine starts, and a tool it starts, are admitted with the session's key", { skip, timeout: 60_000 }, async (t) => {
  const { machine, forwarded } = await machineFor(t);
  assert.equal(await viaMachine(machine), '200', "the machine's own child (the CLI's place)");
  assert.equal(await viaMachine(machine, 2), '200', "its child's child (a tool's tool)");
  assert.equal(forwarded.length, 2);
  assert.equal(await outsider(machine), '403', 'beside them, an outsider still is not');
});
