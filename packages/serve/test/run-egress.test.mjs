// RunCreate `egress: "open"` (runegress/1, run-egress.ts): a server token's start keeps it on the run's launch and its read,
// on both create routes; a console key or session (a workspace member's) is refused 403 by name and nothing starts; a
// start without it keeps the server's list; a trigger's run has it only when the launch hook's host sent it on the
// firing's start, and a trigger's own target cannot carry it. The network it makes is in workspace-computer-deps.test.mjs
// and the proxy's refusals under open in the computer package's egress tests.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { readLaunchBody } from "../dist/run-launch.js";
import { prepareLaunch } from "../dist/runs-over-store.js";
import { agent, call, client, cookieOf, scratch, serve, whenFree, withEnv } from "./support.mjs";
import { hookServer } from "./trigger-support.mjs";

const { mintSecret } = await import("../dist/standard-webhooks.js");

const saved = "/agents/writer/runs";
const input = { content: "Install the packages." };
const inline = {
  external: { source: "example", kind: "writer", id: "one", version: "1" },
  definition: { name: "Writer", instructions: "Answer.", skills: [], tools: [] },
};
const FAKE_DOCKER = new URL("./fixtures/fake-docker.mjs", import.meta.url).pathname;
const launchOf = async (store, runId) => readLaunchBody((await store.runs.launch(runId)).body);

test("a server token opens one run's egress on either create route, kept on its launch and its read; without it the run keeps the server's list", async (t) => {
  const { api, store } = await serve(t, { runner: false });
  assert.equal((await api("POST", "/agents", agent("writer"))).status, 201);
  assert.equal((await api("GET", "/capabilities")).body.features.egress_open, true);
  for (const [path, extra] of [[saved, {}], ["/runs", inline]]) {
    // Named for a caller or not, a server token is the host.
    for (const headers of [{}, { "AgentRun-Caller": "reader" }]) {
      const open = await api("POST", path, { ...extra, input, egress: "open" }, headers);
      assert.equal(open.status, 202, JSON.stringify(open.body.error));
      const launch = await launchOf(store, open.body.run_id);
      assert.equal(launch.egress, "open", `${path}: the launch keeps it`);
      assert.ok(launch.boxAllow !== undefined, "the server's list is still stamped beside it");
      assert.equal((await api("GET", `/runs/${open.body.run_id}`)).body.egress, "open", `${path}: the run read says it`);
    }
    const plain = await api("POST", path, { ...extra, input });
    assert.equal(plain.status, 202);
    assert.equal((await launchOf(store, plain.body.run_id)).egress, undefined, `${path}: the default is the server's list`);
    assert.equal("egress" in (await api("GET", `/runs/${plain.body.run_id}`)).body, false);
    for (const egress of ["closed", "*", true, { open: true }]) {
      const wrong = await api("POST", path, { ...extra, input, egress });
      assert.equal(wrong.status, 422, `${JSON.stringify(egress)}: ${JSON.stringify(wrong.body)}`);
      assert.deepEqual(wrong.body.error.fields.map((one) => [one.field, one.reason]), [["egress", "not_an_option"]]);
    }
  }
  // An agent's definition takes no egress: it is a run's, and the host's.
  assert.equal((await api("POST", "/agents", agent("other", { egress: "open" }))).status, 422);
});

test("a console key or session, a workspace member's credential, is refused egress 403 by name on both routes, and nothing starts", async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const server = await serve(t, { accounts: true, openSetup: true, runner: false });
  const origin = `http://127.0.0.1:${server.port}`;
  const setup = await call(server.port, { method: "POST", path: "/v2/setup", headers: { origin, "content-type": "application/json" }, body: { password: "not-a-secret" } });
  const headers = { origin, cookie: cookieOf(setup) };
  const session = client(server.baseUrl, null);
  const made = await session("POST", "/settings/api-keys", { name: "member" }, headers);
  assert.equal(made.status, 201);
  assert.equal((await server.api("POST", "/agents", agent("writer"))).status, 201);
  const before = (await server.api("GET", "/runs")).body.runs.length;
  for (const auth of [headers, { authorization: `Bearer ${made.body.api_key}` }]) {
    for (const [path, extra] of [[saved, {}], ["/runs", inline]]) {
      const start = (fields) => session("POST", path, { ...extra, input, ...fields }, auth);
      const refused = await start({ egress: "open" });
      assert.equal(refused.status, 403, JSON.stringify(refused.body));
      assert.equal(refused.body.error.code, "forbidden");
      assert.equal(refused.body.error.details.reason, "server_token_only");
      assert.equal(refused.body.error.details.field, "egress");
      assert.match(refused.body.error.message, /Only a server token can set egress/);
      // A value that is no option is refused the same: who may send the field is checked first.
      assert.equal((await start({ egress: "closed" })).status, 403);
    }
  }
  assert.equal((await server.api("GET", "/runs")).body.runs.length, before, "no refused start made a run");
  const ordinary = await session("POST", saved, { input }, { authorization: `Bearer ${made.body.api_key}` });
  assert.equal(ordinary.status, 202, "an ordinary start by the same key goes on");
  assert.equal((await launchOf(server.store, ordinary.body.run_id)).egress, undefined);
});

test("a trigger's run has open egress only when the launch hook's host sends it on the firing's start; the trigger's own target cannot carry it", { timeout: 60_000 }, async (t) => {
  let api;
  let opened = true;
  const firings = [];
  const hook = await hookServer(t, async (res, firing) => {
    firings.push(firing);
    const run = await api("POST", `/agents/${firing.agent_id}/runs`, { input: firing.input, max_cost_usd: 0.5, ...(opened ? { egress: "open" } : {}), trigger_firing: { trigger_id: firing.trigger_id, firing_id: firing.firing_id } });
    res.writeHead(run.status, { "content-type": "application/json" }).end(JSON.stringify({ run_id: run.body.run_id }));
  });
  const server = await serve(t, { runner: false, launchHook: { url: hook.url, secret: mintSecret() } });
  api = server.api;
  assert.equal((await api("POST", "/agents", agent("writer", { max_cost_usd: 0.5 }))).status, 201);
  const target = { kind: "start_run", agent_id: "writer", input: { content: "Say hello." }, max_cost_usd: 0.5 };
  const carried = await api("POST", "/triggers", { name: "carried", source: { kind: "schedule", every_s: 86_400 }, target: { ...target, egress: "open" } });
  assert.equal(carried.status, 422, `a trigger's target is no way to open a run: ${JSON.stringify(carried.body)}`);
  // Two triggers, each fired once: a schedule skips a firing while its last run is still queued (no runner here).
  const runs = [];
  for (const [name, open] of [["opened", true], ["plain", false]]) {
    const trigger = await api("POST", "/triggers", { name, source: { kind: "schedule", every_s: 86_400 }, target });
    assert.equal(trigger.status, 201, JSON.stringify(trigger.body));
    opened = open;
    const fired = await api("POST", `/triggers/${trigger.body.id}/fire`, undefined, { "idempotency-key": `${name}-1` });
    assert.equal(fired.status, 202, JSON.stringify(fired.body));
    assert.equal(fired.body.status, "started", JSON.stringify(fired.body));
    runs.push(fired.body.run_id);
  }
  assert.equal((await launchOf(server.store, runs[0])).egress, "open", "the host's start opened it");
  assert.equal((await launchOf(server.store, runs[1])).egress, undefined, "a firing the host started plainly keeps the list");
  // The host's second start of a firing answers its run only with the egress its first start gave it.
  const again = (firing, extra) => api("POST", `/agents/${firing.agent_id}/runs`, { input: firing.input, max_cost_usd: 0.5, ...extra, trigger_firing: { trigger_id: firing.trigger_id, firing_id: firing.firing_id } });
  for (const [firing, other, same, run] of [[firings[0], {}, { egress: "open" }, runs[0]], [firings[1], { egress: "open" }, {}, runs[1]]]) {
    const mismatched = await again(firing, other);
    assert.equal(mismatched.body.error?.code, "idempotency_mismatch", JSON.stringify(mismatched.body));
    assert.match(mismatched.body.error.message, /different egress/);
    const replayed = await again(firing, same);
    assert.equal(replayed.status, 202, JSON.stringify(replayed.body));
    assert.equal(replayed.body.run_id, run);
  }
});

test("a native job takes no egress (422 not_allowed): its source's own session runs it, with no computer of this server's", async () => {
  const native = { runtime: "codex", project: "/srv/native-project", machine_id: "machine-1", selector: { kind: "project" }, connected: true, fingerprint: "f", configuration: [], skills: [], mcp_servers: [], issues: [], capabilities: { launch: true } };
  const revision = { id: "rev-native", kind: "agentic", body: { instructions: "Answer.", native, tools: [] } };
  const entry = { agent: { id: "native", name: "native" }, revision, version: 1 };
  // Past the field checks, the start stops at the first dep these fakes leave out: any refusal but egress's will do.
  const deps = { runBodyIssues: () => [], pinnedOf: async () => ({ revision, version: 1 }), inputIssuesOf: async () => [], explainRun: async (issues) => issues, told: (error) => error, readyFiles: async () => {} };
  const refusalOf = async (body) => {
    try {
      await prepareLaunch(deps, entry, { input: { content: "hi" }, ...body });
      return undefined;
    } catch (error) {
      return error;
    }
  };
  const refused = await refusalOf({ egress: "open" });
  assert.deepEqual(refused?.extra?.fields?.map((one) => [one.field, one.reason]), [["egress", "not_allowed"]], refused?.message);
  assert.doesNotMatch((await refusalOf({}))?.message ?? "", /takes no egress/);
});

test("a pane start that asks open joins no live pane held to the list, 409 and nothing made; the same egress joins, and a start that asks nothing joins the pane as it is", { timeout: 120_000 }, async (t) => {
  // A fake docker first on PATH and Docker's box listed (run-tool-deny.test.mjs's): a pane's agent has a sandbox computer,
  // and with no runner here none is ever started.
  const dir = await scratch(t);
  await mkdir(join(dir, "bin"));
  await mkdir(join(dir, "state"));
  await writeFile(join(dir, "bin", "docker"), `#!/bin/sh\nexport FAKE_DOCKER_STATE='${join(dir, "state")}'\nexec '${process.execPath}' '${FAKE_DOCKER}' "$@"\n`, { mode: 0o755 });
  withEnv(t, { AGENTRUN_EXPERIMENTAL_CODEX_TUI: "1", PATH: `${join(dir, "bin")}:${process.env.PATH}`, FAKE_DOCKER_STATE: join(dir, "state"), AGENTRUN_BOXES: "docker" }, ["AGENTRUN_EXPERIMENTAL_CODEX_TUI", "AGENTRUN_DOCKER_IMAGE", "AGENTRUN_BOX_ALLOW", "DAYTONA_API_KEY"]);
  const { api } = await serve(t, { runner: false });
  for (const id of ["listed-pane", "open-pane"]) assert.equal((await whenFree(() => api("POST", "/agents", agent(id, { instructions: "Answer.", tools: ["read"], computer: { kind: "sandbox", provider: "docker" } })))).status, 201);
  const pane = (agentId, extra = {}) => api("POST", `/agents/${agentId}/runs`, { input: { content: "" }, pane: "codex", ...extra });
  const listed = await pane("listed-pane");
  assert.equal(listed.status, 202, JSON.stringify(listed.body));
  const open = await pane("open-pane", { egress: "open" });
  assert.equal(open.status, 202, JSON.stringify(open.body));
  const refused = await pane("listed-pane", { egress: "open" });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.error.code, "agent_not_runnable");
  assert.match(refused.body.error.message, /this server's list, and this start asks for open egress/);
  assert.equal((await api("GET", "/runs?agent=listed-pane")).body.runs.length, 1, "nothing more was made");
  for (const extra of [{ egress: "open" }, {}]) {
    const joined = await pane("open-pane", extra);
    assert.equal(joined.status, 200, JSON.stringify(joined.body));
    assert.deepEqual([joined.body.run_id, joined.body.existing, joined.body.egress], [open.body.run_id, true, "open"], JSON.stringify(extra));
  }
});

test("under AGENTRUN_BOX_ALLOW=none, where open is no network either, a pane start that asks open joins the live pane started without it", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  await mkdir(join(dir, "bin"));
  await mkdir(join(dir, "state"));
  await writeFile(join(dir, "bin", "docker"), `#!/bin/sh\nexport FAKE_DOCKER_STATE='${join(dir, "state")}'\nexec '${process.execPath}' '${FAKE_DOCKER}' "$@"\n`, { mode: 0o755 });
  withEnv(t, { AGENTRUN_EXPERIMENTAL_CODEX_TUI: "1", PATH: `${join(dir, "bin")}:${process.env.PATH}`, FAKE_DOCKER_STATE: join(dir, "state"), AGENTRUN_BOXES: "docker", AGENTRUN_BOX_ALLOW: "none" }, ["AGENTRUN_EXPERIMENTAL_CODEX_TUI", "AGENTRUN_DOCKER_IMAGE", "DAYTONA_API_KEY"]);
  const { api } = await serve(t, { runner: false });
  assert.equal((await whenFree(() => api("POST", "/agents", agent("offline-pane", { instructions: "Answer.", tools: ["read"], computer: { kind: "sandbox", provider: "docker" } })))).status, 201);
  const pane = (extra = {}) => api("POST", "/agents/offline-pane/runs", { input: { content: "" }, pane: "codex", ...extra });
  const first = await pane();
  assert.equal(first.status, 202, JSON.stringify(first.body));
  const joined = await pane({ egress: "open" });
  assert.equal(joined.status, 200, JSON.stringify(joined.body));
  assert.deepEqual([joined.body.run_id, joined.body.existing], [first.body.run_id, true]);
});
