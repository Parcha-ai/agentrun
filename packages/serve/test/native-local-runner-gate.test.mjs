// A local native connection runs its CLI on the runner's host, as the server's user. The run-start check (server.ts)
// refuses one on a server that serves others: API-only, with a public URL, or bound to an address other than loopback.
// This holds the runner to the same rule at the claim itself (serves-others.ts, on what the runner knows of its server):
// a runner whose environment is API-only or names a public URL, one apart from its server with no answer from it (a
// hosted runner, whatever its environment names), one told nothing, or one whose facts throw fails the run before the
// CLI is launched or a session is opened, however the run got past the start. A runner beside a loopback server runs it.
//
// Through the real loop (startRunner over createDispatchLoop and createNativeLoop), the connection made by the server's
// own route against the fake CLIs (native-fixtures), which log every call.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { serve } from './support.mjs';
import { nativeFixture } from './native-fixtures/setup.mjs';
import { openSqliteStore } from '../dist/store/index.js';
import { createDispatchLoop } from '../dist/runner/dispatch.js';
import { createNativeLoop } from '../dist/runner/native-loop.js';
import { startRunner } from '../dist/runner/runner.js';
import { runnerFacts } from '../dist/runner/main.js';

const sealKey = Buffer.alloc(32, 7);
const NAMES = ['PATH', 'HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'NATIVE_TEST_LOG'];

/** `facts`: what the runner is told of its server (AdapterSpecDeps.serverFacts): 'server', the test server's own (a
 *  runner beside it, as the CLI's is); 'absent', nothing; or a function given as is. */
async function endedRun(t, runnerEnv, { facts = 'server', without = [] } = {}) {
  let runner, store;
  t.after(async () => { await runner?.close(); await store?.close(); });
  const fixture = await nativeFixture(t);
  const before = Object.fromEntries(NAMES.map(name => [name, process.env[name]]));
  for (const name of NAMES) process.env[name] = fixture.env[name];
  t.after(() => { for (const name of NAMES) { if (before[name] === undefined) delete process.env[name]; else process.env[name] = before[name]; } });
  const served = await serve(t, { runner: false });
  const { api, data, store: reader } = served;
  const env = { ...process.env, ...runnerEnv };
  for (const name of without) delete env[name];
  const told = facts === 'server' ? { serverFacts: served.serverFacts } : facts === 'absent' ? {} : { serverFacts: facts(env) };
  const connected = await api('POST', '/native/connect', { project: fixture.project, runtime: 'claude-code' });
  assert.equal(connected.status, 200, JSON.stringify(connected.body));
  const agentId = connected.body.agent.agent_id;
  assert.equal((await api('PUT', `/agents/${agentId}/definition`, { definition: { instructions: '', learning: false } })).status, 200);
  const start = await api('POST', `/agents/${agentId}/runs`, { input: { content: 'Answer once.' } });
  assert.equal(start.status, 202, JSON.stringify(start.body));
  const callsBefore = (await fixture.calls()).length;
  store = await openSqliteStore({ dataDir: data, role: 'runner' });
  runner = startRunner({
    store, name: 'native-local-gate', leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30,
    createLoop: createDispatchLoop({ launchOf: runId => store.runs.launch(runId), resolve: (_name, launch) => createNativeLoop(launch, { store, data, sealKey, env, ...told }) }),
  });
  const from = Date.now();
  for (;;) {
    const row = await reader.runs.get(start.body.run_id);
    if (['ended', 'failed', 'stopped'].includes(row.state) && row.runner === null) {
      const run = await api('GET', `/runs/${start.body.run_id}`);
      return { row, run: run.body, launched: (await fixture.calls()).slice(callsBefore) };
    }
    if (Date.now() - from > 30_000) assert.fail(`the run never ended: ${JSON.stringify({ state: row.state, summary: row.summary })}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

// Each refusal names the variable that says the server serves others, so an operator knows which setting refused it.
for (const [why, runnerEnv, said] of [
  ['API-only', { AGENTRUN_API_ONLY: '1' }, 'AGENTRUN_API_ONLY is on'],
  ['with a public URL', { AGENTRUN_PUBLIC_URL: 'https://agents.example.test' }, 'AGENTRUN_PUBLIC_URL is set'],
  ['on Render', { RENDER_EXTERNAL_URL: 'https://agents.example.test' }, 'RENDER_EXTERNAL_URL is set'],
  ['with an unreadable API-only value', { AGENTRUN_API_ONLY: 'yes please' }, 'AGENTRUN_API_ONLY is set to a value that is neither on nor off'],
]) {
  test(`a runner ${why} fails a local native run at its claim and never launches the CLI`, { timeout: 60_000 }, async t => {
    const { row, run, launched } = await endedRun(t, runnerEnv);
    assert.deepEqual(launched.map(call => `${call.runtime} ${call.args.join(' ')}`), [], 'the runner launched the local CLI');
    assert.equal(row.state, 'failed', JSON.stringify({ state: row.state, outcome: row.outcome, summary: row.summary }));
    assert.equal(row.summary, `Native connections run only on an AgentRun server bound to loopback on the source machine, without a public URL. This runner's environment says its server serves others: ${said}.`);
    assert.equal(run.status, 'failed', JSON.stringify(run));
  });
}

test('a runner on loopback with neither runs a local native run as before', { timeout: 60_000 }, async t => {
  const { row, launched } = await endedRun(t, { AGENTRUN_API_ONLY: '0' });
  assert.equal(row.outcome, 'completed', JSON.stringify({ state: row.state, outcome: row.outcome, summary: row.summary }));
  assert.ok(launched.length > 0, 'the CLI ran');
});

// The runner decides with the shared rule (serves-others.ts) on what it knows of its server, never its environment alone:
// a hosted runner's environment names neither API-only nor a public URL. Told nothing, or told something it can't read,
// it can't show that its server serves no one else, and refuses.
const BARE = ['AGENTRUN_API_ONLY', 'AGENTRUN_PUBLIC_URL', 'RENDER_EXTERNAL_URL'];
const UNPROVEN = 'Native connections run only on an AgentRun server bound to loopback on the source machine, without a public URL. This runner can\'t show that its server serves no one else: ';
for (const [why, facts, said] of [
  ['in a process of its own, with an environment that names neither (a hosted runner)', env => () => runnerFacts(env), 'it runs apart from its server, with no answer from it that it serves no one else'],
  ['told nothing of its server', 'absent', 'it runs apart from its server, with no answer from it that it serves no one else'],
  ['whose facts of its server throw', () => () => { throw new Error('facts unreadable'); }, "its server's facts could not be read"],
]) {
  test(`a runner ${why} fails a local native run at its claim and never launches the CLI`, { timeout: 60_000 }, async t => {
    const { row, launched } = await endedRun(t, {}, { facts, without: BARE });
    assert.deepEqual(launched.map(call => `${call.runtime} ${call.args.join(' ')}`), [], 'the runner launched the local CLI');
    assert.equal(row.state, 'failed', JSON.stringify({ state: row.state, outcome: row.outcome, summary: row.summary }));
    assert.equal(row.summary, `${UNPROVEN}${said}.`);
  });
}

test('a runner beside a loopback server with no public URL (self-host), its environment naming neither, runs a local native run', { timeout: 60_000 }, async t => {
  const { row, launched } = await endedRun(t, {}, { without: BARE });
  assert.equal(row.outcome, 'completed', JSON.stringify({ state: row.state, outcome: row.outcome, summary: row.summary }));
  assert.ok(launched.length > 0, 'the CLI ran');
});

test("strict confinement checks the current native binding before launching a local CLI", async t => {
  const { row, launched } = await endedRun(t, { AGENTRUN_PROCESS_CONFINEMENT: "strict" });
  assert.deepEqual(launched, []);
  assert.equal(row.state, "failed");
  assert.match(row.summary, /descendants/);
});

test("strict HTTP admission refuses a local connection before probing the CLI", async t => {
  const fixture = await nativeFixture(t);
  const { withEnv } = await import("./support.mjs");
  withEnv(t, { ...Object.fromEntries(NAMES.map(name => [name, fixture.env[name]])), AGENTRUN_PROCESS_CONFINEMENT: "strict" });
  const { api } = await serve(t, { runner: false });
  const connected = await api("POST", "/native/connect", { project: fixture.project, runtime: "claude-code" });
  assert.equal(connected.status, 200);
  const id = connected.body.agent.agent_id;
  const before = await fixture.calls();
  const start = await api("POST", `/agents/${id}/runs`, { input: { content: "Answer once." } });
  assert.deepEqual(await fixture.calls(), before);
  assert.equal(start.status, 409);
  assert.equal(start.body.error.code, "agent_not_runnable");
  assert.match(start.body.error.message, /descendants/);
});
