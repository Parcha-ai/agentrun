// The session machine's model proxy admits the session's key only from the processes the machine starts (spawn: Codex's
// app-server) and their descendants (its tools). The key is in app-server's environment, which another process of the same
// user can read; that process, with the right key, is refused, and the provider is never asked. No Codex binary: each
// caller is a node process (fixtures/peer-caller.cjs) asking the proxy as Codex does. The provider is a fake fetch.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CODEX_ROUTES, gatewayHandler } from '../dist/host/process.js';
import { localMachine } from '../dist/host/machine.js';

const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-peer-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const CALLER = fileURLToPath(new URL('./fixtures/peer-caller.cjs', import.meta.url));
const route = { routes: CODEX_ROUTES, models: { model: 'luna-test' }, credential: () => 'fake', target: 'https://provider.invalid' };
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
      return new Response(`event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_1' } })}\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  } });
  const machine = await acquire({ ctx: { runId: 'r-peer', halt: () => {}, signal: new AbortController().signal }, model: gatewayHandler(route) });
  t.after(() => machine.close());
  return { machine, forwarded };
}

/** A caller the machine starts, as it starts Codex: its status, once it has asked. */
async function viaMachine(machine, depth = 0) {
  const proc = await machine.spawn({ command: process.execPath, args: [CALLER, machine.modelUrl, machine.modelKey, String(depth)] });
  proc.send('go');
  let status = '';
  for await (const line of proc.lines()) status += line;
  await proc.exited;
  return status.trim();
}

/** A caller of the same user the machine never started, holding the session's key. */
function outsider(machine) {
  const child = spawn(process.execPath, [CALLER, machine.modelUrl, machine.modelKey, '0'], { stdio: ['pipe', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => (out += chunk));
  child.stdin.end('go\n');
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', () => resolve(out.trim()));
  });
}

test("another process of the session's user, with the session's key, is refused by the machine's proxy, and the provider is never asked", { skip, timeout: 60_000 }, async (t) => {
  const { machine, forwarded } = await machineFor(t);
  assert.equal(await outsider(machine), '403', 'the right key, from a process the machine did not start');
  assert.equal(forwarded.length, 0, 'nothing reached the provider');
});

test("the process the machine starts, and a tool it starts, are admitted with the session's key", { skip, timeout: 60_000 }, async (t) => {
  const { machine, forwarded } = await machineFor(t);
  assert.equal(await viaMachine(machine), '200', "the machine's own child (Codex's place)");
  assert.equal(await viaMachine(machine, 2), '200', "its child's child (a tool's tool)");
  assert.equal(forwarded.length, 2);
  assert.equal(await outsider(machine), '403', 'beside them, an outsider still is not');
  assert.equal(forwarded.length, 2);
});
