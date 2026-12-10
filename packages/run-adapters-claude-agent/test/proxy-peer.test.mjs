// The session machine's model proxy admits the session's key only from the process the machine starts (the CLI, through
// the SDK's spawn hook): never from that process's children (the CLI's own re-exec, a tool), nor from the host that
// runs the SDK. The key is in the CLI's environment, which another process of the same user can read; that process,
// with the right key, is refused, and the provider is never asked. Enforced by default; with the host's switch
// (PEER_CHECK_ENV) at log the check only logs. No CLI: each caller is a node process (fixtures/peer-caller.cjs) asking
// the proxy as the CLI does. The provider is a fake fetch. proxy-peer-real.test.mjs runs the pinned CLI itself.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { localMachine } from '../dist/host/machine.js';
import { gatewayHandler } from '../dist/host/process.js';
import { parentWatchHere } from '@parcha/agentrun-kernel/host';
// The host's switch, by the name a deployment sets (the kernel's PEER_CHECK_ENV).
const PEER_CHECK_ENV = 'AGENTRUN_MODEL_PROXY_PEER_CHECK';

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

/** A machine whose proxy enforces the check (the default: no switch), or only logs it (`enforce: false`: the switch says
 *  `log`). */
async function machineFor(t, { enforce = true, watch } = {}) {
  const forwarded = [];
  const logged = [];
  const acquire = localMachine({ dir: mkdtempSync(join(ROOT, 'm-')), ...(watch ? { parentWatch: watch } : {}), env: { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== PEER_CHECK_ENV)), ...(enforce ? {} : { [PEER_CHECK_ENV]: 'log' }) }, proxy: {
    log: (message, detail) => logged.push(JSON.stringify([message, detail ?? null])),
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
  return { machine, forwarded, logged };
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

test("the process the machine starts is admitted with the session's key; its child (the CLI's own re-exec) and its child's child are refused", { skip, timeout: 60_000 }, async (t) => {
  const { machine, forwarded } = await machineFor(t);
  assert.equal(await viaMachine(machine), '200', "the machine's own child (the CLI's place)");
  assert.equal(forwarded.length, 1);
  assert.equal(await viaMachine(machine, 1), '403', "a child of the CLI's place");
  assert.equal(await viaMachine(machine, 2), '403', "its child's child (a tool's tool)");
  assert.equal(await outsider(machine), '403', 'and an outsider');
  assert.equal(forwarded.length, 1, 'none of them reached the provider');
});

test("the host that runs the SDK (the CLI's parent), with the session's key, is refused", { skip, timeout: 60_000 }, async (t) => {
  const { machine, forwarded } = await machineFor(t);
  const res = await fetch(`${machine.modelUrl}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${machine.modelKey}`, 'anthropic-version': '2023-06-01' }, body: JSON.stringify({ model: 'claude-main', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }], stream: true }) });
  assert.equal(res.status, 403);
  assert.equal(forwarded.length, 0);
});

test("with the host's switch at log the check only logs: the outsider is admitted, and one would_refuse line names it, with no key", { skip, timeout: 60_000 }, async (t) => {
  const { machine, forwarded, logged } = await machineFor(t, { enforce: false });
  assert.equal(await outsider(machine), '200');
  assert.equal(forwarded.length, 1);
  const lines = logged.filter((line) => line.includes('model_proxy.peer')).map((line) => JSON.parse(line)[1]);
  assert.deepEqual(lines.map((d) => [d.verdict, d.reason, d.session]), [['would_refuse', 'pid-chain', 'r-peer']]);
  assert.equal(logged.join('\n').includes(machine.modelKey), false, "the session's key is in no line");
});

// The CLI starts under the parent watch: setpriv execs it in place (the pid spawned is the CLI's), the shim forks it (the
// pid spawned is the shim's, and the CLI is its child). Either way the process pinned is the one the CLI runs in.
for (const how of ['shim', 'pdeathsig']) {
  const under = how === 'shim' ? 'the parent-watch shim, which forks the CLI' : 'setpriv, which execs it in place';
  test(`(launched under ${under}) the process the CLI runs in is admitted with the session's key; its child is refused`, { skip: skip || (how === 'pdeathsig' && parentWatchHere() !== 'pdeathsig' && 'no setpriv with --pdeathsig here'), timeout: 60_000 }, async (t) => {
    const { machine, forwarded, logged } = await machineFor(t, { watch: how });
    assert.equal(await viaMachine(machine), '200', "the CLI's place, under the watch");
    assert.equal(forwarded.length, 1);
    assert.equal(await viaMachine(machine, 1), '403', "a child of the CLI's place");
    assert.equal(await outsider(machine), '403', 'and an outsider');
    assert.equal(forwarded.length, 1, 'neither reached the provider');
    assert.deepEqual(logged.filter((line) => line.includes('model_proxy.peer')).map((line) => JSON.parse(line)[1].verdict), ['refused', 'refused']);
  });
}
