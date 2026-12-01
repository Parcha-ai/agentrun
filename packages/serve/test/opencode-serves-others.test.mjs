// OpenCode (harness opencode) is off on a server that serves others: one with the API-only profile, a public URL, or a
// listener past loopback (opencode-off.ts). Every way an opencode agent comes to be is refused there in the same words:
// a deploy, a definition's save, a template's apply and an inline run (422 input_invalid, definition.harness,
// not_allowed). An opencode agent already saved can't start a run (409 agent_not_runnable, the same field), and the
// harness list stops offering opencode. A runner beside such a server, given its facts, a runner given none, and a
// runner in a process of its own (which can't prove whom its server serves, the hosted image's environment included)
// refuse the claim of an opencode run before OpenCode starts: no process, no scratch folder. A server on loopback on its
// own machine, with its runner beside it, runs opencode as before.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { agent, follow, scratch, scratchDir, serve, withEnv } from "./support.mjs";
import { stranger } from "./fixtures/stranger.mjs";

const { runnerBeside } = await import("../dist/runner/beside.js");

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const STAND_IN = new URL("./fixtures/fake-opencode-serve.mjs", import.meta.url);
/** The gateway's key in these tests: no real one. */
const GATEWAY_KEY = `not-a-secret-${"gateway"}`;
/** The refusal's words, whichever entry said them. */
const OFF = /^OpenCode \(harness opencode\) is off on a server that serves others: its plugins run on the server's host and it installs an unlocked plugin package at every session start\. An agent on it runs only on an AgentRun server bound to loopback on your own machine/;
/** An API-only server's tokens here: a backend's, scoped to a workspace, and its operator's. No real ones. */
const SCOPED = `fake-test-key-${"scoped"}-0123456789abcdef`;
const OPERATOR = `fake-test-key-${"operator"}-0123456789abcdef`;
const withHeaders = (server, headers) => (method, path, body) => server.api(method, path, body, headers);
/** A server that serves others, each way it can, and its clients: `agents` for the agent routes (on an API-only server,
 *  a backend's in its workspace, as the routes are served there), `runs` for an inline run and the run list. */
const SERVES_OTHERS = [
  ["API-only", { apiOnly: true, tokens: [{ id: "v2", token: SCOPED }, { id: "ops", token: OPERATOR }], workspaceTokens: ["v2"] }, (server) => ({ agents: withHeaders(server, { authorization: `Bearer ${SCOPED}`, "agentrun-workspace": "org:acme.one_1" }), runs: withHeaders(server, { authorization: `Bearer ${OPERATOR}` }) })],
  ["public-URL", { publicUrl: "https://agentrun.example.com" }, (server) => ({ agents: server.api, runs: server.api })],
  ["non-loopback", { host: "0.0.0.0" }, (server) => ({ agents: server.api, runs: server.api })],
  // A loopback server whose runs run on runners in processes of their own (--no-runner), which can't prove whom it serves.
  ["runners-apart", { runnerApart: true }, (server) => ({ agents: server.api, runs: server.api })],
];

/** serve's gateway on loopback: each Responses request answered at once with one line and its usage. */
async function gateway(t) {
  const server = createServer(async (req, res) => {
    if (stranger(req, res, { own: (path) => path.startsWith("/v1/") })) return;
    for await (const _chunk of req);
    const events = [{ type: "response.output_text.delta", delta: "OpenCode answered." }, { type: "response.completed", response: { usage: { input_tokens: 10, output_tokens: 10 } } }];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

/** OpenCode's stand-in, behind a fake OpenCode that first writes `marker`: the marker says OpenCode was started. Its env
 *  (the stand-in's and the gateway's), set in this process for the test, and returned for a process of its own. */
async function fakeOpenCode(t) {
  const dir = await scratch(t);
  const marker = join(dir, "opencode-started");
  const fake = join(dir, "fake-opencode.mjs");
  writeFileSync(fake, `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, String(process.pid));\nawait import(${JSON.stringify(STAND_IN.href)});\n`);
  const env = {
    AGENTRUN_OPENCODE_STANDIN: "1",
    AGENTRUN_SERVE_OPENCODE_STANDIN: JSON.stringify({ command: process.execPath, args: [fake] }),
    AGENT_MODEL_BASE_URL: await gateway(t),
    AGENT_MODEL: "gpt-test",
    AGENT_MODEL_API_KEY: GATEWAY_KEY,
    AGENT_MODEL_PRICE: "1,2,0.5",
  };
  withEnv(t, env);
  return { marker, env };
}

/** `answer` refused with `status` and `code`, in the words, at definition.harness, reason not_allowed. */
const refused = (answer, status, code) => {
  assert.equal(answer.status, status, JSON.stringify(answer.body));
  assert.equal(answer.body.error?.code, code, JSON.stringify(answer.body));
  assert.match(answer.body.error.message, OFF);
  const problem = (answer.body.error.fields ?? []).find((one) => one.field === "definition.harness");
  assert.ok(problem, `names definition.harness: ${JSON.stringify(answer.body)}`);
  assert.equal(problem.reason, "not_allowed", JSON.stringify(problem));
  assert.match(problem.message, OFF);
};

const MANIFEST = `---
name: coder
version: 1.0.0
description: Writes code.
harness: [opencode]
tools: []
---
Write the code.
`;

for (const [shape, options, clients] of SERVES_OTHERS) {
  test(`${shape}: a deploy, a definition's save, a template's apply and an inline run of an opencode agent are each refused in the words`, { timeout: 90_000 }, async (t) => {
    await fakeOpenCode(t);
    const root = join(await scratch(t), "templates");
    mkdirSync(join(root, "coder"), { recursive: true });
    writeFileSync(join(root, "coder", "agent.md"), MANIFEST);
    const { agents, runs } = clients(await serve(t, { ...options, templates: root, runner: false }));
    refused(await agents("POST", "/agents", agent("coder", { harness: "opencode" })), 422, "input_invalid");
    assert.equal((await agents("GET", "/agents/coder")).status, 404, "no agent saved");

    const made = await agents("POST", "/agents", agent("helper", { harness: "pi" }));
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const { definition } = (await agents("GET", `/agents/${made.body.agent_id}`)).body;
    refused(await agents("PUT", `/agents/${made.body.agent_id}/definition`, { definition: { ...definition, harness: "opencode" } }), 422, "input_invalid");
    assert.equal((await agents("GET", `/agents/${made.body.agent_id}`)).body.definition.harness, "pi", "the saved definition is kept");

    refused(await agents("POST", "/templates/coder/apply", { parameters: {} }), 422, "input_invalid");

    const inline = await runs("POST", "/runs", { external: { source: "backend", kind: "expert", id: "coder-1", version: 1 }, definition: { name: "Coder", instructions: "Write the code.", skills: [], tools: [], harness: "opencode" }, input: { content: "Write it." } });
    refused(inline, 422, "input_invalid");
    const listed = await runs("GET", "/runs");
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    assert.deepEqual(listed.body.runs, [], "no run made");
  });

  test(`${shape}: an opencode agent saved on loopback can't start a run once the same data is served so: 409 agent_not_runnable, in the words`, { timeout: 90_000 }, async (t) => {
    await fakeOpenCode(t);
    const first = await serve(t, { runner: false });
    assert.equal((await first.api("POST", "/agents", agent("coder", { harness: "opencode" }))).status, 201);
    await first.stop();
    const { runs } = clients(await serve(t, { ...options, data: first.data, runner: false }));
    refused(await runs("POST", "/agents/coder/runs", { input: { content: "Say what you did." } }), 409, "agent_not_runnable");
    assert.deepEqual((await runs("GET", "/runs")).body.runs, [], "no run made");
  });

  test(`${shape}: the harness list offers no opencode, in the words`, { timeout: 60_000 }, async (t) => {
    await fakeOpenCode(t);
    const { runs: api } = clients(await serve(t, { ...options, runner: false }));
    const offer = (await api("GET", "/capabilities")).body.harnesses.find((one) => one.id === "opencode");
    assert.equal(offer.available, false, JSON.stringify(offer));
    assert.match(offer.reason, OFF);
    assert.equal(offer.notAllowed, undefined, "the mark is the server's own, never served");
    assert.deepEqual([offer.default_model, offer.models], [null, []], JSON.stringify(offer));
  });
}

test("loopback, on its own machine: the harness list offers opencode, and an opencode agent deploys and runs: OpenCode starts", { timeout: 90_000 }, async (t) => {
  const { marker } = await fakeOpenCode(t);
  const { api } = await serve(t, { faux: undefined });
  const offer = (await api("GET", "/capabilities")).body.harnesses.find((one) => one.id === "opencode");
  assert.equal(offer.available, true, JSON.stringify(offer));
  assert.equal((await api("POST", "/agents", agent("coder", { harness: "opencode" }))).status, 201);
  const run = await api("POST", "/agents/coder/runs", { input: { content: "Say what you did." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const { last } = await follow(api, run.body.run_id, ["completed", "failed"], { deadlineMs: 60_000 });
  assert.equal(last.status, "completed", JSON.stringify((await api("GET", `/runs/${run.body.run_id}`)).body));
  assert.ok(existsSync(marker), "the fake OpenCode was started");
});

test("an agent's opencode revision, saved on loopback, is not made current once the same data has a public URL", { timeout: 90_000 }, async (t) => {
  await fakeOpenCode(t);
  const first = await serve(t, { runner: false });
  assert.equal((await first.api("POST", "/agents", agent("coder", { harness: "opencode" }))).status, 201);
  const { definition } = (await first.api("GET", "/agents/coder")).body;
  const moved = await first.api("PUT", "/agents/coder/definition", { definition: { ...definition, version: undefined, harness: "pi" } });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  const { revisions } = (await first.api("GET", "/agents/coder/revisions")).body;
  await first.stop();
  const { api } = await serve(t, { data: first.data, publicUrl: "https://agentrun.example.com", runner: false });
  const older = revisions.find((one) => one.definition.harness === "opencode");
  assert.ok(older, JSON.stringify(revisions));
  refused(await api("POST", "/agents/coder/current", { revision: older.revision }), 422, "input_invalid");
  assert.equal((await api("GET", "/agents/coder")).body.definition.harness, "pi", "the current revision is kept");
});

test("a schedule on an opencode agent, saved on loopback, fired by hand once the same data has a public URL: its firing starts no run, in the words", { timeout: 90_000 }, async (t) => {
  await fakeOpenCode(t);
  const first = await serve(t, { runner: false });
  assert.equal((await first.api("POST", "/agents", agent("coder", { harness: "opencode" }))).status, 201);
  const created = await first.api("POST", "/triggers", { name: "hourly", source: { kind: "schedule", every_s: 3600 }, target: { kind: "start_run", agent_id: "coder", input: { content: "Say what you did." }, max_cost_usd: 0.5 } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  await first.stop();
  const { api } = await serve(t, { data: first.data, publicUrl: "https://agentrun.example.com", runner: false });
  const fired = await api("POST", `/triggers/${created.body.id}/fire`, undefined, { "idempotency-key": "by-hand-1" });
  assert.ok(fired.status < 500, JSON.stringify(fired.body));
  let firing;
  for (const end = Date.now() + 30_000; !firing; await sleep(100)) {
    firing = (await api("GET", `/triggers/${created.body.id}/firings`)).body.firings?.find((one) => one.status !== "pending");
    assert.ok(firing || Date.now() < end, "the firing ends");
  }
  assert.notEqual(firing.status, "started", JSON.stringify(firing));
  assert.equal(firing.run_id ?? null, null, JSON.stringify(firing));
  assert.match(JSON.stringify(firing), /OpenCode \(harness opencode\) is off on a server that serves others/, JSON.stringify(firing));
  assert.deepEqual((await api("GET", "/runs")).body.runs, [], "no run made");
});

/** A loopback server with no runner, an opencode agent and its run queued there: what a runner on the same data claims. */
async function queuedOpenCodeRun(t) {
  const opencode = await fakeOpenCode(t);
  const server = await serve(t, { runner: false });
  assert.equal((await server.api("POST", "/agents", agent("coder", { harness: "opencode" }))).status, 201);
  const run = await server.api("POST", "/agents/coder/runs", { input: { content: "Say what you did." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  return { ...opencode, server, runId: run.body.run_id };
}

const refusedAtClaim = async ({ server, runId, marker }) => {
  const { last } = await follow(server.api, runId, ["completed", "failed", "cancelled"], { deadlineMs: 60_000 });
  const ended = (await server.api("GET", `/runs/${runId}`)).body;
  assert.equal(last.status, "failed", JSON.stringify(ended));
  assert.match(JSON.stringify(ended), /OpenCode \(harness opencode\) is off on a server that serves others/, JSON.stringify(ended));
  assert.equal(existsSync(marker), false, "OpenCode never started");
  assert.equal(existsSync(scratchDir(server.data, runId)), false, "no scratch folder was laid for the run");
};

for (const [shape, serverFacts] of [
  ["listens on every interface", { host: "0.0.0.0", runner: { placement: "beside" } }],
  ["listens on a name that resolves past loopback", { host: "localhost", lookup: async () => [{ address: "10.1.2.3" }], runner: { placement: "beside" } }],
  ["has a public URL", { host: "127.0.0.1", publicUrl: "https://agentrun.example.com", runner: { placement: "beside" } }], // key-gate: loopback-rule a loopback server with a public URL
]) {
  test(`a runner beside a server that ${shape}, given that server's facts, refuses the claim of an opencode run before OpenCode starts`, { timeout: 90_000 }, async (t) => {
    const queued = await queuedOpenCodeRun(t);
    const runner = await runnerBeside(queued.server.data, { env: process.env, serverFacts });
    t.after(() => runner.close());
    await refusedAtClaim(queued);
  });
}

test("a runner told nothing of its server refuses it too: it fails closed", { timeout: 90_000 }, async (t) => {
  const queued = await queuedOpenCodeRun(t);
  const runner = await runnerBeside(queued.server.data, { env: process.env });
  t.after(() => runner.close());
  await refusedAtClaim(queued);
});

// A runner in a process of its own: a plain one, and one in the hosted image's environment (the image's own NODE_ENV and
// AGENTRUN_IN_IMAGE, none of AGENTRUN_API_ONLY, AGENTRUN_PUBLIC_URL or RENDER_EXTERNAL_URL). The hosted runner reads a
// store at a URL; this one reads the server's SQLite store, as no Postgres is here: the rule never reads the store.
for (const [shape, own] of [
  ["(agentrun-serve runner)", {}],
  ["in the hosted image's environment, with none of the three names", { NODE_ENV: "production", AGENTRUN_IN_IMAGE: "1" }],
]) test(`a runner in a process of its own ${shape} refuses the claim of an opencode run before OpenCode starts`, { timeout: 120_000 }, async (t) => {
  const queued = await queuedOpenCodeRun(t);
  const home = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-opencode-off-home-"));
  // NODE_TEST_CONTEXT: the stand-in's own guard (a test runner's) holds in the runner's process too, so a runner that
  // took the claim would start the fake OpenCode there.
  const env = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, XDG_CONFIG_HOME: home, TMPDIR: process.env.TMPDIR ?? tmpdir(), AGENTRUN_TELEMETRY: "0", AGENTRUN_ACCOUNTS: "0", AGENTRUN_RUN_USER: "same", NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT, ...queued.env, ...own };
  for (const name of ["AGENTRUN_API_ONLY", "AGENTRUN_PUBLIC_URL", "RENDER_EXTERNAL_URL"]) assert.equal(env[name], undefined, `${name} is not in the runner's environment`);
  const child = spawn(process.execPath, [CLI, "runner", "--data", queued.server.data, "--name", "apart-1"], { env, stdio: ["ignore", "pipe", "pipe"] });
  const said = { out: "", err: "" };
  child.stdout.on("data", (chunk) => void (said.out += chunk));
  child.stderr.on("data", (chunk) => void (said.err += chunk));
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
    rmSync(home, { recursive: true, force: true });
  });
  const end = Date.now() + 30_000;
  while (!/^Runner apart-1 ready: /m.test(said.out) && child.exitCode === null && Date.now() < end) await sleep(50);
  assert.match(said.out, /^Runner apart-1 ready: /m, JSON.stringify(said));
  await refusedAtClaim(queued);
  child.kill("SIGTERM");
  assert.equal((await exited).code, 0, `the runner stops cleanly: ${said.err}`);
});

// A guard of the test's own: the fake OpenCode, on a runner beside a loopback server given its facts, is started (so an
// absent marker above means OpenCode never started, not a fake that never writes it).
test("a runner beside its server, in its process, given the facts of a loopback server with no public URL and not API-only, runs an opencode claim: the fake OpenCode starts", { timeout: 90_000 }, async (t) => {
  const queued = await queuedOpenCodeRun(t);
  const runner = await runnerBeside(queued.server.data, { env: process.env, serverFacts: queued.server.serverFacts });
  t.after(() => runner.close());
  const { last } = await follow(queued.server.api, queued.runId, ["completed", "failed", "cancelled"], { deadlineMs: 60_000 });
  assert.equal(last.status, "completed", JSON.stringify((await queued.server.api("GET", `/runs/${queued.runId}`)).body));
  assert.ok(existsSync(queued.marker), "the fake OpenCode was started");
});
