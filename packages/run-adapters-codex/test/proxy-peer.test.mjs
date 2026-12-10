// The session machine's model proxy admits the session's key only from the process the machine spawns (Codex's
// app-server), never from that process's children (Codex's code-mode host, where the model's code runs; a tool). The
// key is in app-server's environment, which another process of the same user can read; that process, with the right
// key, is refused, and the provider is never asked. Enforced by default; with the host's switch (PEER_CHECK_ENV) at log
// the check only logs. No Codex binary: each caller is a node process (fixtures/peer-caller.cjs) asking the proxy as
// Codex does. The provider is a fake fetch. proxy-peer-real.test.mjs runs the pinned Codex itself.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CODEX_ROUTES, gatewayHandler } from '../dist/host/process.js';
import { localMachine } from '../dist/host/machine.js';
import { parentWatchHere } from '@parcha/agentrun-kernel/host';
// The host's switch, by the name a deployment sets (the kernel's PEER_CHECK_ENV).
const PEER_CHECK_ENV = 'AGENTRUN_MODEL_PROXY_PEER_CHECK';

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

/** A machine whose proxy enforces the check (the default: no switch), or only logs it (`enforce: false`: the switch says
 *  `log`). */
async function machineFor(t, { enforce = true, watch } = {}) {
  const forwarded = [];
  const logged = [];
  if (enforce) delete process.env[PEER_CHECK_ENV];
  else process.env[PEER_CHECK_ENV] = 'log';
  const acquire = localMachine({ dir: mkdtempSync(join(ROOT, 'm-')), ...(watch ? { parentWatch: watch } : {}), proxy: {
    log: (message, detail) => logged.push(JSON.stringify([message, detail ?? null])),
    hooks: { beforeRequest: async () => {}, afterRequest: async () => {} },
    tools: [],
    fetch: async () => {
      forwarded.push(1);
      return new Response(`event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_1' } })}\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  } });
  const machine = await acquire({ ctx: { runId: 'r-peer', halt: () => {}, signal: new AbortController().signal }, model: gatewayHandler(route) });
  delete process.env[PEER_CHECK_ENV];
  t.after(() => machine.close());
  return { machine, forwarded, logged };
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

test("the process the machine spawns is admitted with the session's key; its child (Codex's code-mode host) and its child's child are refused", { skip, timeout: 60_000 }, async (t) => {
  const { machine, forwarded } = await machineFor(t);
  assert.equal(await viaMachine(machine), '200', "the machine's own child (app-server's place)");
  assert.equal(forwarded.length, 1);
  assert.equal(await viaMachine(machine, 1), '403', "a child of app-server's place, with the key read from its environment (the code-mode host)");
  assert.equal(await viaMachine(machine, 2), '403', "its child's child (a tool's tool)");
  assert.equal(await outsider(machine), '403', 'and an outsider');
  assert.equal(forwarded.length, 1, 'none of them reached the provider');
});

test("with the host's switch at log the check only logs: the outsider is admitted, and one would_refuse line names it, with no key", { skip, timeout: 60_000 }, async (t) => {
  const { machine, forwarded, logged } = await machineFor(t, { enforce: false });
  assert.equal(await outsider(machine), '200');
  assert.equal(forwarded.length, 1);
  const lines = logged.filter((line) => line.includes('model_proxy.peer')).map((line) => JSON.parse(line)[1]);
  assert.deepEqual(lines.map((d) => [d.verdict, d.reason, d.session]), [['would_refuse', 'pid-chain', 'r-peer']]);
  assert.equal(logged.join('\n').includes(machine.modelKey), false, "the session's key is in no line");
});

// Codex starts under the parent watch: setpriv execs it in place (the pid spawned is app-server's), the shim forks it
// (the pid spawned is the shim's, and app-server is its child). Either way the process pinned is the one Codex runs in.
for (const how of ['shim', 'pdeathsig']) {
  const under = how === 'shim' ? 'the parent-watch shim, which forks Codex' : 'setpriv, which execs it in place';
  test(`(launched under ${under}) the process Codex runs in is admitted with the session's key; its child is refused`, { skip: skip || (how === 'pdeathsig' && parentWatchHere() !== 'pdeathsig' && 'no setpriv with --pdeathsig here'), timeout: 60_000 }, async (t) => {
    const { machine, forwarded, logged } = await machineFor(t, { watch: how });
    assert.equal(await viaMachine(machine), '200', "app-server's place, under the watch");
    assert.equal(forwarded.length, 1);
    assert.equal(await viaMachine(machine, 1), '403', "a child of app-server's place (code-mode's host)");
    assert.equal(await outsider(machine), '403', 'and an outsider');
    assert.equal(forwarded.length, 1, 'neither reached the provider');
    assert.deepEqual(logged.filter((line) => line.includes('model_proxy.peer')).map((line) => JSON.parse(line)[1].verdict), ['refused', 'refused']);
  });
}
