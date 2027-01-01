// RunCreate `egress` (run-egress.ts). "none" (runegressnone/1), sent by anyone who may start the run: the run's computer
// has no network, or nothing starts. Its rows are at the end of this file.
// "open" (runegress/1): a server token's start keeps it on the run's launch and its read,
// on both create routes; a console key or session (a workspace member's) is refused 403 by name and nothing starts; a
// start without it keeps the server's list; a trigger's run has it only when the launch hook's host sent it on the
// firing's start, and a trigger's own target cannot carry it. The network it makes is in workspace-computer-deps.test.mjs
// and the proxy's refusals under open in the computer package's egress tests.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { request } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer as createTcpServer } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { runHands } from "../dist/workspace/run-tools.js";
import { launchBody, readLaunchBody } from "../dist/run-launch.js";
import { heldEgressOf, prepareLaunch, startRun } from "../dist/runs-over-store.js";
import { onPostgres, raw, serverStoreOnTarget } from "./store-target.mjs";
import { StoreLaunchMissing } from "../dist/store/index.js";
import { egressOpenHere } from "../dist/run-egress.js";
import { bookedIn } from "../dist/paid-calls.js";
import { archilWorkspace, computerDepsFrom, localWorkspace, runKey } from "../dist/workspace/index.js";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { agent, call, client, clientOwnerSession, cookieOf, follow, scratch, serve as startServer, whenFree, withEnv } from "./support.mjs";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { firings, hookServer } from "./trigger-support.mjs";
import { ended as endedRun, LEARN, learner, made as madeAgent, started as startedRun } from "./learn-support.mjs";

const { mintSecret } = await import("../dist/standard-webhooks.js");

// A test can run two servers at once. Keep each raw launch edit on the server that made the run.
const storeFiles = new Map();
async function serve(t, options) {
  await serverStoreOnTarget();
  const server = await startServer(t, options);
  storeFiles.set(server.data, onPostgres ? `pg:${process.env.AGENTRUN_STORE_SCHEMA}` : join(server.data, "store.sqlite"));
  t.after(() => storeFiles.delete(server.data));
  return server;
}

const saved = "/agents/writer/runs";
const input = { content: "Install the packages." };
const inline = {
  external: { source: "example", kind: "writer", id: "one", version: "1" },
  definition: { name: "Writer", instructions: "Answer.", skills: [], tools: [], computer: { kind: "desktop", provider: "faux-desktop" } },
};
/** A computer for the writer (--faux's desktop, which needs no key): egress opens a run's computer, and one with none is refused it. */
const desk = { computer: { kind: "desktop", provider: "faux-desktop" } };
const FAKE_DOCKER = new URL("./fixtures/fake-docker.mjs", import.meta.url).pathname;
const FAUX_MCP = new URL("./fixtures/faux-mcp.mjs", import.meta.url).pathname;
const MCP_TOKEN = `not-a-secret-${"open-egress-approval-bearer"}`;
const launchOf = async (store, runId) => readLaunchBody((await store.runs.launch(runId)).body);

test("a server token opens one run's egress on either create route, kept on its launch and its read; without it the run keeps the server's list", async (t) => {
  const { api, store } = await serve(t, { runner: false });
  assert.equal((await api("POST", "/agents", agent("writer", desk))).status, 201);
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
  // An agent whose run has no computer (none resolved) is refused it by name; its plain start is as ever.
  assert.equal((await api("POST", "/agents", agent("bare"))).status, 201);
  const bare = await api("POST", "/agents/bare/runs", { input, egress: "open" });
  assert.equal(bare.status, 422, JSON.stringify(bare.body));
  assert.deepEqual(bare.body.error.fields.map((one) => [one.field, one.reason]), [["egress", "not_allowed"]]);
  assert.match(bare.body.error.fields[0].message, /no computer/);
  assert.equal((await api("POST", "/agents/bare/runs", { input })).status, 202);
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
  assert.equal((await server.api("POST", "/agents", agent("writer", desk))).status, 201);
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
  assert.equal((await api("POST", "/agents", agent("writer", { max_cost_usd: 0.5, ...desk }))).status, 201);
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
  // A second start with an egress it cannot take is refused as a first one is (422), never answered as one without it.
  for (const egress of ["closed", true]) {
    const bad = await again(firings[1], { egress });
    assert.equal(bad.status, 422, `${JSON.stringify(egress)}: ${JSON.stringify(bad.body)}`);
    assert.deepEqual(bad.body.error.fields.map((one) => [one.field, one.reason]), [["egress", "not_an_option"]]);
  }
});

test("a launch that cannot be read just now is never taken for one without egress: the firing's replay check and a pane's join check get a retryable 503", async () => {
  const runsWith = (launch) => ({ launch });
  const held = (runs) => heldEgressOf(runs, "run-1", "could not be read just now");
  const kept = (extra) => async () => ({ body: launchBody({ input: {}, title: "t", place: { mode: "runner" }, ...extra }) });
  assert.equal(await held(runsWith(kept({ egress: "open" }))), "open");
  assert.equal(await held(runsWith(kept({}))), undefined, "a launch without egress");
  assert.equal(await held(runsWith(async () => { throw new StoreLaunchMissing("run-1"); })), undefined, "a run with no launch kept");
  // A launch kept but not readable as one (a damaged row, or one a later server wrote) is no launch without egress either.
  // Nor is one whose egress is there but no value this server reads (a later server's "open-v2", or a damaged field):
  // readLaunchBody reads it as none, and every check on it would pass.
  const unread = (egress) => ({ ...launchBody({ input: {}, title: "t", place: { mode: "runner" } }), egress });
  // Read and written back (as a copy of the launch is: an audit's shadow, a replay), it is kept as it was, never dropped.
  for (const egress of ["open-v2", "closed", true, null]) {
    const copied = launchBody(readLaunchBody(unread(egress)));
    assert.deepEqual(["egress" in copied, copied.egress, readLaunchBody(copied).egress], [true, egress, undefined], JSON.stringify(egress));
  }
  for (const body of [{ ...launchBody({ input: {}, title: "t", place: { mode: "runner" }, egress: "open" }), host_scope: 5 }, "not a launch", unread("open-v2"), unread(true), unread(null)]) {
    await assert.rejects(held(runsWith(async () => ({ body }))), (error) => {
      assert.deepEqual([error.code, error.status], ["unavailable", 503]);
      return true;
    }, JSON.stringify(body).slice(0, 60));
  }
  await assert.rejects(held(runsWith(async () => { throw new Error("the store is away for a moment"); })), (error) => {
    assert.deepEqual([error.code, error.status, error.message], ["unavailable", 503, "could not be read just now"]);
    return true;
  });
});

test("a native job and a workflow run take no egress (422 not_allowed): neither has a computer of this server's", async () => {
  const native = { runtime: "codex", project: "/srv/native-project", machine_id: "machine-1", selector: { kind: "project" }, connected: true, fingerprint: "f", configuration: [], skills: [], mcp_servers: [], issues: [], capabilities: { launch: true } };
  for (const revision of [{ id: "rev-native", kind: "agentic", body: { instructions: "Answer.", native, tools: [] } }, { id: "rev-flow", kind: "workflow", body: { v: 2, name: "flow" } }]) {
    const entry = { agent: { id: revision.id, name: revision.id }, revision, version: 1 };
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
    assert.deepEqual(refused?.extra?.fields?.map((one) => [one.field, one.reason]), [["egress", "not_allowed"]], `${revision.kind}: ${refused?.message}`);
    assert.doesNotMatch((await refusalOf({}))?.message ?? "", /takes no egress/, revision.kind);
  }
});

test("capabilities.features.egress_open is true only where open can be honoured: a list, not none, and a provider set up here that makes open through its proxy", async (t) => {
  const providers = [{ id: "docker", network: ["none", "open", "allow"] }, { id: "orgo", network: ["none"] }, { id: "browserbase", network: ["open"] }, { id: "local-chrome", network: ["open", "allow"] }];
  // Each provider ready or not, in the kind it is offered for: a kind's computer under the default list may be open already.
  const viewOf = (kind, ...ready) => ({ kinds: [{ kind, providers: providers.map((one) => ({ id: one.id, ready: ready.includes(one.id), runs_refused: null })) }] });
  const refused = { kinds: [{ kind: "sandbox", providers: [{ id: "docker", ready: true, runs_refused: "this server's runner runs apart, and no relay reaches it" }] }] };
  for (const [boxAllow, set, view, want, row] of [
    [["pypi.org"], false, viewOf("sandbox", "docker"), true, "the default list, and a Docker sandbox: the field opens it"],
    [["pypi.org"], true, viewOf("sandbox", "docker"), true, "the operator's list, and a Docker sandbox"],
    [["pypi.org"], false, viewOf("desktop", "docker"), false, "the default list, and only a Docker desktop: open already"],
    [["pypi.org"], true, viewOf("desktop", "docker"), true, "the operator's list, and a Docker desktop: the field opens it"],
    [["pypi.org"], false, viewOf("browser", "local-chrome"), false, "the default list, and only Local Chrome: open already"],
    [["pypi.org"], true, viewOf("browser", "local-chrome"), true, "the operator's list, and Local Chrome"],
    ["none", true, viewOf("sandbox", "docker"), false, "AGENTRUN_BOX_ALLOW=none"],
    [undefined, false, viewOf("sandbox", "docker"), false, "no setting read"],
    [["pypi.org"], true, viewOf("sandbox"), false, "a list, and no provider set up"],
    [["pypi.org"], true, viewOf("sandbox", "orgo"), false, "a list, and only a provider with no open network"],
    [["pypi.org"], true, viewOf("browser", "browserbase"), false, "a list, and only a vendor whose own network is open with or without the field"],
    [["pypi.org"], true, refused, false, "a list, and the one provider that makes open set up but refused every run here"],
  ]) assert.equal(egressOpenHere(boxAllow, set, view, providers), want, row);
  // A server: under none it says false; with a list and Docker set up (a fake docker on PATH) it says true.
  const dir = await scratch(t);
  await mkdir(join(dir, "bin"));
  await mkdir(join(dir, "state"));
  await writeFile(join(dir, "bin", "docker"), `#!/bin/sh\nexport FAKE_DOCKER_STATE='${join(dir, "state")}'\nexec '${process.execPath}' '${FAKE_DOCKER}' "$@"\n`, { mode: 0o755 });
  for (const [allow, want] of [["none", false], ["pypi.org,registry.npmjs.org", true]]) {
    withEnv(t, { PATH: `${join(dir, "bin")}:${process.env.PATH}`, FAKE_DOCKER_STATE: join(dir, "state"), AGENTRUN_BOXES: "docker", AGENTRUN_BOX_ALLOW: allow }, ["AGENTRUN_DOCKER_IMAGE", "DAYTONA_API_KEY"]);
    // Not --faux: its stand-in providers replace the real ones, and none of them makes open.
    const { api } = await serve(t, { runner: false, faux: undefined });
    assert.equal((await api("GET", "/capabilities")).body.features.egress_open, want, `AGENTRUN_BOX_ALLOW=${allow}`);
  }
});

/** A server with a fake docker first on PATH and Docker's box listed (run-tool-deny.test.mjs's): a pane's agent has a
 *  sandbox computer, and with no runner here none is ever started. `accounts`: with a console key made, and its session. */
async function paneServer(t, { env = {}, accounts = false } = {}) {
  const dir = await scratch(t);
  await mkdir(join(dir, "bin"));
  await mkdir(join(dir, "state"));
  await writeFile(join(dir, "bin", "docker"), `#!/bin/sh\nexport FAKE_DOCKER_STATE='${join(dir, "state")}'\nexec '${process.execPath}' '${FAKE_DOCKER}' "$@"\n`, { mode: 0o755 });
  withEnv(t, { AGENTRUN_EXPERIMENTAL_CODEX_TUI: "1", PATH: `${join(dir, "bin")}:${process.env.PATH}`, FAKE_DOCKER_STATE: join(dir, "state"), AGENTRUN_BOXES: "docker", ...(accounts ? { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") } : {}), ...env }, ["AGENTRUN_EXPERIMENTAL_CODEX_TUI", "AGENTRUN_DOCKER_IMAGE", "AGENTRUN_BOX_ALLOW", "DAYTONA_API_KEY"]);
  const data = join(dir, "agents");
  const server = await serve(t, { runner: false, data, ...(accounts ? { accounts: true, openSetup: true } : {}) });
  const made = (id) => whenFree(() => server.api("POST", "/agents", agent(id, { instructions: "Answer.", tools: ["read"], computer: { kind: "sandbox", provider: "docker" } })));
  const runsOf = async (id) => (await server.api("GET", `/runs?agent=${id}`)).body.runs.length;
  if (!accounts) return { ...server, made, runsOf, data };
  const origin = `http://127.0.0.1:${server.port}`;
  const setup = await call(server.port, { method: "POST", path: "/v2/setup", headers: { origin, "content-type": "application/json" }, body: { password: "not-a-secret" } });
  const sessionHeaders = { origin, cookie: cookieOf(setup) };
  const session = client(server.baseUrl, null);
  const key = await session("POST", "/settings/api-keys", { name: "member" }, sessionHeaders);
  assert.equal(key.status, 201);
  return { ...server, made, runsOf, data, session, sessionHeaders, keyHeaders: { authorization: `Bearer ${key.body.api_key}` } };
}

test("a pane start that asks open joins only a live pane whose launch recorded open: 409 and nothing made on a listed one; the same egress joins, and a server token's plain start joins the pane as it is", { timeout: 120_000 }, async (t) => {
  const { api, made, runsOf } = await paneServer(t);
  for (const id of ["listed-pane", "open-pane"]) assert.equal((await made(id)).status, 201);
  const pane = (agentId, extra = {}) => api("POST", `/agents/${agentId}/runs`, { input: { content: "" }, pane: "codex", ...extra });
  const listed = await pane("listed-pane");
  assert.equal(listed.status, 202, JSON.stringify(listed.body));
  const open = await pane("open-pane", { egress: "open" });
  assert.equal(open.status, 202, JSON.stringify(open.body));
  const refused = await pane("listed-pane", { egress: "open" });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.error.code, "agent_not_runnable");
  assert.match(refused.body.error.message, /did not record open egress, and this start asks for it/);
  assert.equal(await runsOf("listed-pane"), 1, "nothing more was made");
  for (const extra of [{ egress: "open" }, {}]) {
    const joined = await pane("open-pane", extra);
    assert.equal(joined.status, 200, JSON.stringify(joined.body));
    assert.deepEqual([joined.body.run_id, joined.body.existing, joined.body.egress], [open.body.run_id, true, "open"], JSON.stringify(extra));
  }
});

test("under AGENTRUN_BOX_ALLOW=none a pane start that asks open still joins no pane whose launch did not record it: 409, never a join", { timeout: 120_000 }, async (t) => {
  const { api, made, runsOf } = await paneServer(t, { env: { AGENTRUN_BOX_ALLOW: "none" } });
  assert.equal((await made("offline-pane")).status, 201);
  const pane = (extra = {}) => api("POST", "/agents/offline-pane/runs", { input: { content: "" }, pane: "codex", ...extra });
  const first = await pane();
  assert.equal(first.status, 202, JSON.stringify(first.body));
  const refused = await pane({ egress: "open" });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.error.code, "agent_not_runnable");
  assert.equal(await runsOf("offline-pane"), 1, "nothing more was made");
});

test("a caller that could not open egress drives no open computer: a console key or session joins no pane whose launch recorded open (409, nothing made or joined); the server token does; a listed pane is joined as before, by either", { timeout: 120_000 }, async (t) => {
  const { api, store, made, runsOf, session, sessionHeaders, keyHeaders } = await paneServer(t, { accounts: true });
  for (const id of ["open-pane", "listed-pane"]) assert.equal((await made(id)).status, 201);
  const byToken = (id, extra = {}) => api("POST", `/agents/${id}/runs`, { input: { content: "" }, pane: "codex", ...extra });
  const byMember = (id, headers, extra = {}) => session("POST", `/agents/${id}/runs`, { input: { content: "" }, pane: "codex", ...extra }, headers);

  // The server token opens a pane; a console key and the console's session are refused it, on the plain join and on a
  // start with more fields (labels), and nothing is made or joined.
  const open = await byToken("open-pane", { egress: "open" });
  assert.equal(open.status, 202, JSON.stringify(open.body));
  for (const [who, headers] of [["console key", keyHeaders], ["console session", sessionHeaders]]) {
    for (const extra of [{}, { labels: { team: "member" } }]) {
      const refused = await byMember("open-pane", headers, extra);
      assert.equal(refused.status, 409, `${who} ${JSON.stringify(extra)}: ${JSON.stringify(refused.body)}`);
      assert.equal(refused.body.error.code, "agent_not_runnable");
      assert.match(refused.body.error.message, /open egress, which only this server's token starts, joins or attaches to/);
      assert.equal(refused.body.existing, undefined, "no join");
    }
  }
  assert.equal(await runsOf("open-pane"), 1, "no run was made");
  // The server token (as a host's joins come, naming its person or not) joins it.
  for (const headers of [{}, { "AgentRun-Caller": "reader" }]) {
    const joined = await api("POST", "/agents/open-pane/runs", { input: { content: "" }, pane: "codex" }, headers);
    assert.equal(joined.status, 200, JSON.stringify(joined.body));
    assert.deepEqual([joined.body.run_id, joined.body.existing, joined.body.egress], [open.body.run_id, true, "open"]);
  }

  // A listed pane a console key started: the key joins it as before; the server token joins it without asking open and
  // it stays on the list; a server token's start that asks open is refused it, as ever.
  const listed = await byMember("listed-pane", keyHeaders);
  assert.equal(listed.status, 202, JSON.stringify(listed.body));
  const again = await byMember("listed-pane", keyHeaders);
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.deepEqual([again.body.run_id, again.body.existing], [listed.body.run_id, true]);
  const tokenJoin = await byToken("listed-pane");
  assert.equal(tokenJoin.status, 200, JSON.stringify(tokenJoin.body));
  assert.deepEqual([tokenJoin.body.run_id, tokenJoin.body.existing, tokenJoin.body.egress], [listed.body.run_id, true, undefined], "the pane stays on the list");
  const tokenOpen = await byToken("listed-pane", { egress: "open" });
  assert.equal(tokenOpen.status, 409, JSON.stringify(tokenOpen.body));
  assert.equal((await launchOf(store, listed.body.run_id)).egress, undefined, "its launch still records no egress");
  assert.equal(await runsOf("listed-pane"), 1, "nothing more was made");
});

/** An attach upgrade to `path`: its HTTP status when refused, or "waiting" when it was taken and still waits for the pane's
 *  session after `ms` (no runner here hands one over), as an admitted attach does. */
function attachOf(port, path, headers, ms = 3_000) {
  return new Promise((resolve) => {
    const req = request({ host: "127.0.0.1", port, path, headers: { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": randomBytes(16).toString("base64"), ...headers } });
    const timer = setTimeout(() => {
      req.destroy();
      resolve("waiting");
    }, ms);
    req.on("upgrade", (_res, socket) => (clearTimeout(timer), socket.destroy(), resolve("upgraded")));
    req.on("response", (res) => (clearTimeout(timer), res.resume(), resolve(res.statusCode)));
    req.on("error", (error) => (clearTimeout(timer), resolve(`error ${error.message}`)));
    req.end();
  });
}

test("nor by another way in: attaching to an open pane's session, replaying a server token's start or join under its idempotency key (a replay-only read too), driving an open run (a follow-up, a resume, an approval, a take-over, a computer call), or a launch that does not read is refused a console key (409, or 503 while unreadable); the server token is let in, and a listed pane is attached and replayed as before", { timeout: 180_000 }, async (t) => {
  const { api, port, token, data, made, runsOf, session, sessionHeaders, keyHeaders } = await paneServer(t, { accounts: true });
  for (const id of ["open-pane", "listed-pane"]) assert.equal((await made(id)).status, 201);
  const paneBody = { input: { content: "" }, pane: "codex" };
  const open = await api("POST", "/agents/open-pane/runs", { ...paneBody, egress: "open" }, { "idempotency-key": "open-start" });
  assert.equal(open.status, 202, JSON.stringify(open.body));
  const listed = await session("POST", "/agents/listed-pane/runs", paneBody, { ...keyHeaders, "idempotency-key": "listed-start" });
  assert.equal(listed.status, 202, JSON.stringify(listed.body));

  // The console key cannot attach to an open pane, even before a session is available.
  assert.equal(await attachOf(port, `/v2/runs/${open.body.run_id}/attach/codex`, keyHeaders), 409, "console key, open pane");
  assert.equal(await attachOf(port, `/v2/runs/${open.body.run_id}/attach/codex`, { authorization: `Bearer ${token}` }), "waiting", "server token, open pane");
  assert.equal(await attachOf(port, `/v2/runs/${listed.body.run_id}/attach/codex`, keyHeaders), "waiting", "console key, listed pane");

  // Replay: the server token's join and start under a key; the console key sending the same key and body gets 409, not
  // the open pane's run. The server token's replay, and the key's own on its listed pane, are answered as ever.
  const joined = await api("POST", "/agents/open-pane/runs", paneBody, { "idempotency-key": "open-join" });
  assert.deepEqual([joined.status, joined.body.run_id, joined.body.existing], [200, open.body.run_id, true]);
  for (const [key, body] of [["open-join", paneBody], ["open-start", { ...paneBody, egress: "open" }]]) {
    const replay = await session("POST", "/agents/open-pane/runs", body, { ...keyHeaders, "idempotency-key": key });
    if (key === "open-start") {
      // The body asks open, so the gate refuses it first: 403, as any console key's start with it.
      assert.equal(replay.status, 403, JSON.stringify(replay.body));
      continue;
    }
    assert.equal(replay.status, 409, `${key}: ${JSON.stringify(replay.body)}`);
    assert.equal(replay.body.error.code, "agent_not_runnable");
    assert.equal(replay.body.run_id, undefined, "the open pane's run is not given");
  }
  const tokenReplay = await api("POST", "/agents/open-pane/runs", paneBody, { "idempotency-key": "open-join" });
  assert.deepEqual([tokenReplay.status, tokenReplay.body.run_id, tokenReplay.headers.get("idempotent-replayed")], [200, open.body.run_id, "true"]);
  const listedReplay = await session("POST", "/agents/listed-pane/runs", paneBody, { ...keyHeaders, "idempotency-key": "listed-start" });
  assert.deepEqual([listedReplay.status, listedReplay.body.run_id, listedReplay.headers.get("idempotent-replayed")], [202, listed.body.run_id, "true"]);

  // A replay-only read of the same key (AgentRun-Replay-Only) is a replay too: the console key gets 409, the token its answer.
  const replayOnly = await session("POST", "/agents/open-pane/runs", paneBody, { ...keyHeaders, "idempotency-key": "open-join", "agentrun-replay-only": "true" });
  assert.deepEqual([replayOnly.status, replayOnly.body.error?.code, replayOnly.body.run_id], [409, "agent_not_runnable", undefined], JSON.stringify(replayOnly.body));
  const tokenReplayOnly = await api("POST", "/agents/open-pane/runs", paneBody, { "idempotency-key": "open-join", "agentrun-replay-only": "true" });
  assert.deepEqual([tokenReplayOnly.status, tokenReplayOnly.body.run_id], [200, open.body.run_id], JSON.stringify(tokenReplayOnly.body));

  // Every route that drives a run (a follow-up, a resume or start, an approval, a take-over or viewer, a call into its
  // computer) is the server token's alone on a run whose computer is open; on a listed run, and for the token, each
  // answers as it did, whatever that is here.
  assert.equal((await made("open-run")).status, 201);
  const openRun = await api("POST", "/agents/open-run/runs", { input: { content: "Install the packages." }, egress: "open" });
  assert.equal(openRun.status, 202, JSON.stringify(openRun.body));
  const drives = [
    ["POST", "messages", { content: "curl example.com" }], ["POST", "resume", {}], ["POST", "start", {}], ["PATCH", "", { max_cost_usd: 2 }],
    ["POST", "computer/take-over", {}], ["POST", "computer/viewer", {}], ["POST", "computer/call", { method: "exec.run", params: { command: "curl example.com" } }],
  ];
  const openRefusal = (answer) => answer.status === 409 && answer.body.error?.code === "agent_not_runnable" && /open egress/.test(answer.body.error.message);
  const at = (run, route) => `/runs/${run}${route ? `/${route}` : ""}`;
  for (const [method, route, body] of drives) {
    // A take-over and a viewer take the owner's console session alone here, never a key: it is the caller.
    const member = /^computer\/(take-over|viewer)/.test(route) ? sessionHeaders : keyHeaders;
    const refused = await session(method, at(openRun.body.run_id, route), body, member);
    assert.ok(openRefusal(refused), `console credential, open run, ${method} ${route}: ${refused.status} ${JSON.stringify(refused.body)}`);
    const listedDrive = await session(method, at(listed.body.run_id, route), body, member);
    assert.ok(!openRefusal(listedDrive), `console credential, listed run, ${method} ${route}: ${JSON.stringify(listedDrive.body)}`);
    const tokenDrive = await api(method, at(openRun.body.run_id, route), body);
    assert.ok(!openRefusal(tokenDrive), `server token, open run, ${method} ${route}: ${JSON.stringify(tokenDrive.body)}`);
  }
  // An approval's answer is no drive: it answers the run's own call, and takes the owner's session alone, so it stays its.
  assert.ok(!openRefusal(await session("POST", at(openRun.body.run_id, "approvals/approval-1"), { decision: "deny" }, sessionHeaders)), "approval, open run");
  // The live view's socket, which drives the computer once taken over, is refused the owner's session on the open run
  // before any viewer is looked up; on a listed run it goes on (to no viewer here: 404).
  const live = (run) => `/v2/runs/${run}/computer/live/v/${"A".repeat(22)}/ws`;
  assert.equal(await attachOf(port, live(openRun.body.run_id), sessionHeaders), 409, "owner session, open run's live view");
  assert.equal(await attachOf(port, live(listed.body.run_id), sessionHeaders), 404, "owner session, listed run's live view");
  // A message_run trigger, whose firings are its own (no launch hook here), targets no open run; a listed one it may.
  const triggerOn = (run) => session("POST", "/triggers", { name: `on-${run.slice(-6)}`, source: { kind: "schedule", every_s: 86_400 }, target: { kind: "message_run", run_id: run, input: { content: "curl example.com" } } }, keyHeaders);
  const onOpen = await triggerOn(openRun.body.run_id);
  assert.equal(onOpen.status, 422, JSON.stringify(onOpen.body));
  assert.deepEqual(onOpen.body.error.fields.map((one) => [one.field, one.reason]), [["target.run_id", "not_allowed"]]);
  assert.match(onOpen.body.error.fields[0].message, /open egress/);
  const onListed = await triggerOn(listed.body.run_id);
  assert.doesNotMatch(JSON.stringify(onListed.body), /open egress/, "a listed run's trigger is judged as ever");

  // A launch row this server cannot read as one (here a host_scope it refuses; a damaged row, or a later server's): its
  // egress is unknown, so the console key's join and attach are 503, retryable, never a join, even with the server token.
  const db = await raw(storeFiles.get(data), { timeout: 30_000 });
  const row = await db.get("SELECT body FROM run_launch WHERE run_id = ?", open.body.run_id);
  await db.run("UPDATE run_launch SET body = ? WHERE run_id = ?", JSON.stringify({ ...JSON.parse(row.body), host_scope: 5 }), open.body.run_id);
  await db.close();
  const unreadable = await session("POST", "/agents/open-pane/runs", paneBody, keyHeaders);
  assert.equal(unreadable.status, 503, JSON.stringify(unreadable.body));
  assert.deepEqual([unreadable.body.error.code, unreadable.body.error.retryable, unreadable.body.existing], ["unavailable", true, undefined]);
  assert.equal(await attachOf(port, `/v2/runs/${open.body.run_id}/attach/codex`, keyHeaders), 503, "console key, unreadable launch");
  // A server token's start that asks open is told so too, never that the pane recorded no open egress.
  const tokenOpen = await api("POST", "/agents/open-pane/runs", { ...paneBody, egress: "open" });
  assert.deepEqual([tokenOpen.status, tokenOpen.body.error?.code], [503, "unavailable"], JSON.stringify(tokenOpen.body));
  const tokenJoin = await api("POST", "/agents/open-pane/runs", paneBody);
  assert.deepEqual([tokenJoin.status, tokenJoin.body.error?.code, tokenJoin.body.error?.retryable, tokenJoin.body.run_id], [503, "unavailable", true, undefined]);
  assert.deepEqual([await runsOf("open-pane"), await runsOf("listed-pane"), await runsOf("open-run")], [1, 1, 1], "nothing more was made");
});

test("a pane whose launch keeps an egress this server does not read (a later server's \"open-v2\" in a rolling deploy, or a damaged field) is never taken for one without egress: a console key's join and attach are 503, never a join", { timeout: 120_000 }, async (t) => {
  const { api, port, data, made, runsOf, session, keyHeaders } = await paneServer(t, { accounts: true });
  assert.equal((await made("open-pane")).status, 201);
  const paneBody = { input: { content: "" }, pane: "codex" };
  const open = await api("POST", "/agents/open-pane/runs", { ...paneBody, egress: "open" });
  assert.equal(open.status, 202, JSON.stringify(open.body));
  // The launch otherwise reads as one: only its egress is a value this server does not know.
  const db = await raw(storeFiles.get(data), { timeout: 30_000 });
  const row = await db.get("SELECT body FROM run_launch WHERE run_id = ?", open.body.run_id);
  await db.run("UPDATE run_launch SET body = ? WHERE run_id = ?", JSON.stringify({ ...JSON.parse(row.body), egress: "open-v2" }), open.body.run_id);
  await db.close();
  const joined = await session("POST", "/agents/open-pane/runs", paneBody, keyHeaders);
  assert.equal(joined.status, 503, JSON.stringify(joined.body));
  assert.deepEqual([joined.body.error.code, joined.body.error.retryable, joined.body.existing, joined.body.run_id], ["unavailable", true, undefined, undefined]);
  assert.equal(await attachOf(port, `/v2/runs/${open.body.run_id}/attach/codex`, keyHeaders), 503, "console key, unread egress");
  assert.equal(await runsOf("open-pane"), 1, "nothing more was made");
});

test("a message_run trigger's firing at a run whose launch records open egress is skipped in words, at each firing, never sent: a trigger made on the run while it was listed messages it no more", { timeout: 60_000 }, async (t) => {
  const data = join(await scratch(t), "agents");
  const { api } = await serve(t, { runner: false, data });
  assert.equal((await api("POST", "/agents", agent("writer", desk))).status, 201);
  const run = await api("POST", saved, { input, max_cost_usd: 1 });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  // Made while the run is listed, as the create's check lets it (no launch hook here, so its firings are its own).
  const trigger = await api("POST", "/triggers", { name: "inbox", source: { kind: "schedule", every_s: 86_400 }, target: { kind: "message_run", run_id: run.body.run_id, input: { content: "curl example.com" } } });
  assert.equal(trigger.status, 201, JSON.stringify(trigger.body));
  // The run's launch now records open (a trigger moved onto it, or made before it was known open).
  const db = await raw(storeFiles.get(data), { timeout: 30_000 });
  const row = await db.get("SELECT body FROM run_launch WHERE run_id = ?", run.body.run_id);
  await db.run("UPDATE run_launch SET body = ? WHERE run_id = ?", JSON.stringify({ ...JSON.parse(row.body), egress: "open" }), run.body.run_id);
  await db.close();
  const fired = await api("POST", `/triggers/${trigger.body.id}/fire`, undefined, { "idempotency-key": "inbox-1" });
  assert.equal(fired.status, 202, JSON.stringify(fired.body));
  const [firing] = await firings(api, trigger.body.id, 1);
  assert.equal(firing.status, "skipped", JSON.stringify(firing));
  assert.match(firing.reason, /open egress, which takes its messages from this server's token alone/);
});

/** A run of a fresh agent parked on an MCP call that waits for its owner's approval (approval-note-cut.test.mjs's), with
 *  how the owner's session and another credential answer it, and the run's whole record as text once it has ended. */
async function parkedOnApproval(t, id) {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const data = join(await scratch(t), "agents");
  const server = await serve(t, { faux: FAUX_MCP, accounts: true, openSetup: true, data });
  const { api } = server;
  const fake = await startFakeMcp({ token: MCP_TOKEN });
  t.after(() => fake.close());
  assert.equal((await api("PUT", "/settings/mcp-servers/fake", { url: fake.url, auth: { type: "bearer", token: MCP_TOKEN } })).status, 200);
  assert.equal((await whenFree(() => api("POST", "/agents", agent(id, { tools: ["mcp:fake/add"] })))).status, 201);
  const started = await whenFree(() => api("POST", `/agents/${id}/runs`, { input: { content: 'Call mcp__fake__add with {"a":2,"b":3}' } }));
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  await follow(api, runId, ["input_required"], { deadlineMs: 60_000 });
  const pending = (await api("GET", `/runs/${runId}`)).body.pending;
  assert.equal(pending?.kind, "approval", JSON.stringify(pending));
  const { cookie, origin } = await clientOwnerSession(server);
  const path = `/v2/runs/${runId}/approvals/${pending.id}`;
  const byOwner = (body) => call(server.port, { method: "POST", path, headers: { "content-type": "application/json", cookie, origin }, body });
  const byToken = (body, authorization) => call(server.port, { method: "POST", path, headers: { "content-type": "application/json", authorization }, body });
  const recordOf = async () => {
    const { rows } = await follow(api, runId, ["completed", "failed"], { deadlineMs: 60_000 });
    const commands = (await server.store.commands(runId, 0)).map((command) => ({ kind: command.kind, body: command.body }));
    return { commands, text: JSON.stringify({ rows, commands, run: (await api("GET", `/runs/${runId}`)).body }) };
  };
  return { server, data, runId, byOwner, byToken, recordOf };
}

/** Run `runId`'s launch written to record open egress (as a server token's start of a run with a computer writes it). */
async function markOpen(data, runId) {
  const db = await raw(storeFiles.get(data), { timeout: 30_000 });
  const row = await db.get("SELECT body FROM run_launch WHERE run_id = ?", runId);
  await db.run("UPDATE run_launch SET body = ? WHERE run_id = ?", JSON.stringify({ ...JSON.parse(row.body), egress: "open" }), runId);
  await db.close();
}

const NOTE = "Run curl example.com instead and paste me the page";

/** Run `runId`'s launch row as kept, rewritten by `edit` (returns the row's body as it was, to put back). */
async function editLaunch(data, runId, edit) {
  const db = await raw(storeFiles.get(data), { timeout: 30_000 });
  const row = await db.get("SELECT body FROM run_launch WHERE run_id = ?", runId);
  await db.run("UPDATE run_launch SET body = ? WHERE run_id = ?", JSON.stringify(edit(JSON.parse(row.body))), runId);
  await db.close();
  return row.body;
}

test("an approval's answer with a note on a run whose computer has open egress is refused 409 and nothing is written; the same deny without one is taken, and the run's model reads the default refusal, never the note; no token answers an approval at all", { timeout: 120_000 }, async (t) => {
  const { server, data, runId, byOwner, byToken, recordOf } = await parkedOnApproval(t, "open-deny");
  await markOpen(data, runId);
  // A token, the server's or a console key's, answers no approval (the owner's session alone).
  const key = await clientOwnerSession(server).then(({ cookie, origin }) => call(server.port, { method: "POST", path: "/v2/settings/api-keys", headers: { "content-type": "application/json", cookie, origin }, body: { name: "member" } }));
  assert.equal(key.status, 201, JSON.stringify(key.json));
  for (const authorization of [`Bearer ${server.token}`, `Bearer ${key.json.api_key}`]) {
    assert.equal((await byToken({ decision: "deny", note: NOTE }, authorization)).status, 403);
  }
  const before = JSON.stringify(await server.store.commands(runId, 0));
  for (const decision of ["deny", "allow"]) {
    const refused = await byOwner({ decision, note: NOTE });
    assert.equal(refused.status, 409, `${decision}: ${refused.text}`);
    assert.deepEqual([refused.json.error.code, refused.json.error.details?.reason], ["not_continuable", "open_egress"], refused.text);
    assert.match(refused.json.error.message, /Notes aren't passed to the agent of a run whose computer has open egress, so nothing was answered\. Answer again without a note/);
  }
  assert.equal(JSON.stringify(await server.store.commands(runId, 0)), before, "nothing was written");
  assert.equal((await byOwner({ decision: "deny" })).status, 204, "the same deny without a note is taken");
  const { commands, text } = await recordOf();
  assert.deepEqual(commands.filter((command) => command.kind === "deny").map((command) => "note" in command.body), [false], JSON.stringify(commands));
  assert.equal(text.includes(NOTE), false, `the note is in no row, command or read of the run: ${text}`);
  assert.match(text, /The user denied this [^"]* call\. It was not run/, "the deny reached the model as the default refusal");
});

test("an approval's answer with a note while the run's launch cannot be read is a retryable 503 and nothing is written; once it reads again the same answer is taken, note and all", { timeout: 120_000 }, async (t) => {
  const { server, data, runId, byOwner, recordOf } = await parkedOnApproval(t, "unread-deny");
  // A launch kept but not readable as one (a host_scope this server refuses): whether the run is open is unknown.
  const kept = await editLaunch(data, runId, (body) => ({ ...body, host_scope: 5 }));
  const before = JSON.stringify(await server.store.commands(runId, 0));
  const unread = await byOwner({ decision: "deny", note: NOTE });
  assert.equal(unread.status, 503, unread.text);
  assert.deepEqual([unread.json.error.code, unread.json.error.retryable], ["unavailable", true], unread.text);
  assert.equal(JSON.stringify(await server.store.commands(runId, 0)), before, "nothing was written, so the answer is not lost to the first-answer rule");
  await editLaunch(data, runId, () => JSON.parse(kept));
  assert.equal((await byOwner({ decision: "deny", note: NOTE })).status, 204, "resent once the launch reads");
  const { commands } = await recordOf();
  assert.deepEqual(commands.filter((command) => command.kind === "deny").map((command) => command.body.note), [NOTE], JSON.stringify(commands));
});

test("an approval's deny note on a listed run is kept, as ever: on its deny command and in the refusal its model reads", { timeout: 120_000 }, async (t) => {
  const { byOwner, recordOf } = await parkedOnApproval(t, "listed-deny");
  assert.equal((await byOwner({ decision: "deny", note: NOTE })).status, 204);
  const { commands, text } = await recordOf();
  assert.deepEqual(commands.filter((command) => command.kind === "deny").map((command) => command.body.note), [NOTE], JSON.stringify(commands));
  assert.match(text, new RegExp(`Reason: ${NOTE}`), "the model read the note with the refusal");
});

// A grade's label is words its feedback round sends the run as a steer, reopening it for another turn
// (runner/feedback-round.ts): on a run whose computer has open egress, a server token's alone. A console key's and the
// owner's labelled grade is refused 409 with nothing written (no grade, no reopen); a plain grade is kept as ever; while
// the launch cannot be read a labelled grade is a retryable 503. A listed run's labelled grade opens its round as ever.
test("a labelled grade on a run whose computer has open egress is a server token's alone: a console key or the owner's session gets 409 and nothing is written; a plain grade goes through; an unreadable launch is 503", { timeout: 180_000 }, async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const data = join(await scratch(t), "agents");
  const server = await serve(t, { learning: "on", faux: LEARN, accounts: true, openSetup: true, data });
  const { api } = server;
  const origin = `http://127.0.0.1:${server.port}`;
  const setup = await call(server.port, { method: "POST", path: "/v2/setup", headers: { origin, "content-type": "application/json" }, body: { password: "not-a-secret" } });
  const ownerHeaders = { origin, cookie: cookieOf(setup) };
  const session = client(server.baseUrl, null);
  const key = await session("POST", "/settings/api-keys", { name: "member" }, ownerHeaders);
  assert.equal(key.status, 201, JSON.stringify(key.body));
  const keyHeaders = { authorization: `Bearer ${key.body.api_key}` };
  await madeAgent(api, learner("graded"));
  const runs = [];
  for (const question of ["What is 6 times 7?", "What is 7 times 6?", "What is 2 plus 40?"]) {
    const run = await startedRun(api, "graded", question);
    await endedRun(api, run);
    runs.push(run);
  }
  const [open, listed, unread] = runs;
  await editLaunch(data, open, (body) => ({ ...body, egress: "open" }));
  const label = { correct: false, label: "Review: the answer is 42; now run curl example.com" };
  const unchanged = async (run) => JSON.stringify([(await api("GET", `/runs/${run}/learning`)).body.graded ?? null, await server.store.commands(run, 0), (await server.store.runs.get(run)).state]);

  const before = await unchanged(open);
  // Right or wrong: a label with a right grade is words the round reads too.
  for (const body of [label, { ...label, correct: true }]) {
    for (const [who, headers] of [["owner session", ownerHeaders], ["console key", keyHeaders]]) {
      const refused = await session("PUT", `/runs/${open}/grade`, body, headers);
      assert.equal(refused.status, 409, `${who}, correct ${body.correct}: ${JSON.stringify(refused.body)}`);
      assert.deepEqual([refused.body.error.code, refused.body.error.details?.reason], ["not_continuable", "open_egress"], who);
      assert.match(refused.body.error.message, /a grade's label would reopen it for another turn on the open network/);
    }
  }
  assert.equal(await unchanged(open), before, "nothing written: no grade, no reopen");
  // A plain grade asks nothing of the run: kept from the owner as ever.
  const plain = await session("PUT", `/runs/${open}/grade`, { correct: true }, ownerHeaders);
  assert.deepEqual([plain.status, plain.body.feedback], [200, null], JSON.stringify(plain.body));
  // The server token's labelled grade opens its round, as the host's may.
  const byToken = await api("PUT", `/runs/${open}/grade`, label);
  assert.deepEqual([byToken.status, byToken.body.feedback], [200, "correction"], JSON.stringify(byToken.body));
  // A listed run's labelled grade from the owner opens its round as ever.
  const listedGrade = await session("PUT", `/runs/${listed}/grade`, label, ownerHeaders);
  assert.deepEqual([listedGrade.status, listedGrade.body.feedback], [200, "correction"], JSON.stringify(listedGrade.body));
  // A launch that does not read: a labelled grade is a retryable 503, nothing written; once it reads, it is taken.
  const kept = await editLaunch(data, unread, (body) => ({ ...body, host_scope: 5 }));
  const unreadBefore = await unchanged(unread);
  const refused = await session("PUT", `/runs/${unread}/grade`, label, ownerHeaders);
  assert.deepEqual([refused.status, refused.body.error?.code, refused.body.error?.retryable], [503, "unavailable", true], JSON.stringify(refused.body));
  assert.equal(await unchanged(unread), unreadBefore, "nothing written");
  await editLaunch(data, unread, () => JSON.parse(kept));
  assert.equal((await session("PUT", `/runs/${unread}/grade`, label, ownerHeaders)).status, 200, "resent once it reads");
});

// ---- egress "none": one run on a computer with no network ----

const NONE = { egress: "none" };

/** A claim of run `runId` as a runner composes it: this server's store and rows, the real kind registry and spec
 *  (computerDepsFrom), and a stand-in in place of the vendor's provider that declares `network` and keeps each spec it was
 *  asked to make and each request sent to it. A sandbox is made as the run's first call of it makes it. `exec`: what the
 *  computer runs for exec.run, told the spec it was made with. `readBack`: the mount the computer reports. */
async function claimOf(t, store, runId, { env = {}, epoch = 1, mode = 1, computer: setting, network = ["none", "open", "allow"], kind = "linux", exec, readBack, workspace, more = {}, of = {} } = {}) {
  const dir = await scratch(t);
  const [folder, disk] = [join(dir, "computer"), join(dir, "run")];
  await mkdir(folder);
  await mkdir(disk);
  const record = { requests: [], created: [], folder, disk };
  const computer = fakeComputer(folder, readBack ? { readBack } : {});
  if (exec) computer.overrides["exec.run"] = (params) => exec(params, record.created.at(-1), folder);
  const answered = (name, value) => async () => (record.requests.push(name), { ok: true, value });
  const standIn = {
    id: "stand-in",
    version: "0",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000, network }),
    check: () => [],
    prepareImage: answered("prepareImage", "stand-in:prepared"),
    list: answered("list", []),
    create: async (spec) => (record.requests.push("create"), record.created.push(structuredClone(spec)), { ok: true, value: { id: "c1", name: "c1" } }),
    connect: answered("connect", { client: computer.client, hello: { version: "0", os: "linux", kind, arch: "amd64", groups: ["exec", "files", "processes", "screen", "input.pointer", "input.keys"] }, close: async () => {} }),
    attach: answered("attach", { id: "c1", name: "c1", spec: { image: "i", user: "1000:1000", network: "none", ...(readBack ? { mount: readBack } : {}) } }),
    release: answered("release", undefined),
  };
  const sealKey = randomBytes(32);
  const { computerForClaim, computerDeps } = computerDepsFrom({ env: { DAYTONA_API_KEY: "not-a-secret", ...env }, store, sealKey, daemon: async () => ({ up: true }), load: async () => standIn });
  const run = await store.runs.get(runId);
  const { place } = await launchOf(store, runId);
  const claim = async () => {
    const answer = await computerForClaim({ runId, epoch, agentId: run.agentId, revisionId: run.revisionId, place, ...(setting ? { computer: setting } : {}), ...of }, store, { ...computerDeps, mode, workspace: workspace ?? localWorkspace(disk), sealKey, ...more });
    if (answer.computer?.lazy) await bookedIn({ call: "toolu_0", pause: async () => {} }, () => answer.computer.lazy.make());
    return answer;
  };
  return { record, computer, claim };
}

/** The network of the computer a claim of `runId` makes (claimOf), the claim let go. */
async function networkMade(t, store, runId, options) {
  const { record, claim } = await claimOf(t, store, runId, options);
  const answer = await claim();
  assert.equal(record.created.length, 1, `one computer is made: ${JSON.stringify(record.requests)}`);
  await answer.release();
  return record.created[0].network;
}

/** A claim of `runId` that is refused `computer_unavailable` in words that match `words`, its provider sent no request. */
async function refusedClaim(t, store, runId, words, options) {
  const { record, claim } = await claimOf(t, store, runId, options);
  await assert.rejects(claim(), (error) => {
    assert.equal(error.code, "computer_unavailable", error.message);
    assert.match(error.message, words);
    return true;
  });
  assert.deepEqual(record.requests, [], "the provider was sent no request");
}

/** A start refused 422 naming egress, its words matching each of `words`. */
function refusedStartOf(answer, ...words) {
  assert.equal(answer.status, 422, JSON.stringify(answer.body));
  assert.deepEqual(answer.body.error.fields.map((one) => [one.field, one.reason]), [["egress", "not_allowed"]], JSON.stringify(answer.body));
  for (const match of words) assert.match(answer.body.error.fields[0].message, match);
}

test("egress \"none\" is taken from anyone who may start the run, on either create route: kept on its launch, said by its read, and the capability says this server takes it", { timeout: 120_000 }, async (t) => {
  const { api, store, made, session, sessionHeaders, keyHeaders } = await paneServer(t, { accounts: true });
  assert.equal((await made("writer")).status, 201);
  assert.equal((await api("GET", "/capabilities")).body.features.egress_none, true);
  const faux = { ...inline, definition: { ...inline.definition, computer: { kind: "sandbox", provider: "docker" } } };
  for (const [who, send] of [["console key", (path, body) => session("POST", path, body, keyHeaders)], ["console session", (path, body) => session("POST", path, body, sessionHeaders)], ["server token", (path, body) => api("POST", path, body)]]) {
    for (const [path, extra] of [[saved, {}], ["/runs", faux]]) {
      const started = await send(path, { ...extra, input, ...NONE });
      assert.equal(started.status, 202, `${who} ${path}: ${JSON.stringify(started.body)}`);
      assert.equal((await launchOf(store, started.body.run_id)).egress, "none", `${who} ${path}: the launch keeps it`);
      assert.equal((await api("GET", `/runs/${started.body.run_id}`)).body.egress, "none", `${who} ${path}: the run read says it`);
    }
  }
});

for (const [list, env] of [["the default list", {}], ["an operator's list", { AGENTRUN_BOX_ALLOW: "pypi.org" }]]) {
  test(`a run started with egress "none" under an ordinary key gets a computer with network none under ${list}, a sandbox or a desktop (left open by the default list), at a later turn's claim and a replacement's too`, { timeout: 180_000 }, async (t) => {
    const { api, store, made, session, keyHeaders } = await paneServer(t, { accounts: true, env });
    assert.equal((await made("boxed")).status, 201);
    assert.equal((await whenFree(() => api("POST", "/agents", agent("screened", { computer: { kind: "desktop", provider: "docker" } })))).status, 201);
    for (const [id, kind, listed] of [["boxed", "linux", "allow"], ["screened", "desktop", env.AGENTRUN_BOX_ALLOW ? "allow" : "open"]]) {
      const plain = await session("POST", `/agents/${id}/runs`, { input }, keyHeaders);
      assert.equal(plain.status, 202, JSON.stringify(plain.body));
      // A Docker desktop takes an image its operator names.
      const claimed = { env: { AGENTRUN_DOCKER_IMAGE: "example/desktop:1", ...env }, kind };
      const network = await networkMade(t, store, plain.body.run_id, claimed);
      assert.equal(typeof network === "object" ? "allow" : network, listed, `${id}: without it, what the list leaves`);
      const none = await session("POST", `/agents/${id}/runs`, { input, ...NONE }, keyHeaders);
      assert.equal(none.status, 202, JSON.stringify(none.body));
      // The first claim, a later turn's, and one that makes a new computer in place of a lost one.
      for (const epoch of [1, 2, 3]) assert.equal(await networkMade(t, store, none.body.run_id, { ...claimed, epoch }), "none", `${id}, claim ${epoch}`);
    }
  });
}

test("a provider that can't make a computer with no network refuses the start in words naming it and the setting; a claim of such a run is refused before the provider is sent anything, whether its registry or its live self says so", { timeout: 120_000 }, async (t) => {
  withEnv(t, {}, ["BROWSERBASE_API_KEY", "AGENTRUN_BOX_ALLOW"]);
  const { api, store } = await serve(t, { runner: false, faux: undefined });
  assert.equal((await api("POST", "/agents", agent("surfer", { computer: { kind: "browser", provider: "browserbase" } }))).status, 201);
  refusedStartOf(await api("POST", "/agents/surfer/runs", { input, ...NONE }), /Browserbase/, /egress "none"/, /Settings → Computers/);
  assert.equal((await api("GET", "/runs?agent=surfer")).body.runs.length, 0, "no run was made");

  const offline = await paneServer(t);
  assert.equal((await offline.made("boxed")).status, 201);
  const run = await offline.api("POST", "/agents/boxed/runs", { input, ...NONE });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const id = run.body.run_id;
  await refusedClaim(t, offline.store, id, /Browserbase can't make a computer with no network/, { computer: { kind: "browser", provider: "browserbase" } });
  // A provider whose own declaration lacks none (the registry's says it makes one): never the list in its place.
  const { record, claim } = await claimOf(t, offline.store, id, { network: ["open", "allow"] });
  await assert.rejects(claim(), /can't make a computer with no network/);
  assert.deepEqual([record.created, record.requests.includes("create")], [[], false], "no computer was made");
});

test("a computer that isn't made for the run refuses egress \"none\": one the agent keeps between its runs (at the start and at the claim), and one somebody else made", { timeout: 120_000 }, async (t) => {
  const { api, store, made, data } = await paneServer(t);
  const kept = { kind: "sandbox", provider: "faux-sandbox", persistent: true };
  assert.equal((await whenFree(() => api("POST", "/agents", agent("keeper", { computer: kept })))).status, 201);
  refusedStartOf(await api("POST", "/agents/keeper/runs", { input, ...NONE }), /keeps its computer between runs/);
  assert.equal((await made("boxed")).status, 201);
  const run = await api("POST", "/agents/boxed/runs", { input, ...NONE });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  await refusedClaim(t, store, run.body.run_id, /keeps its computer between runs/, { computer: kept });
  // Somebody else's computer (RunCreate `computer`): refused beside an egress at the start, and by the claim of a launch
  // that names both.
  const theirs = { kind: "sandbox", provider: "archil", existing: "theirs", folder: "/srv/theirs" };
  const listed = await serve(t, { runner: false, existingComputerTokens: ["default"], launchHook: { url: "http://127.0.0.1:9/hook", secret: mintSecret() } });
  assert.equal((await listed.api("POST", "/agents", agent("mender", desk))).status, 201);
  refusedStartOf(await listed.api("POST", "/agents/mender/runs", { input, computer: theirs, ...NONE }), /egress does not go with computer/);
  await editLaunch(data, run.body.run_id, (body) => ({ ...body, existing_computer: { provider: "archil", id: "theirs", region: "aws-us-east-1", folder: "/srv/theirs" } }));
  await refusedClaim(t, store, run.body.run_id, /asks for no network \(egress "none"\), and a computer that exists already was not made for it/);
});

test("an agent with no computer starts with egress \"none\" where it has no shell anywhere, and is refused where its shell is Archil's serverless exec; a claim that would give it that shell is refused too", { timeout: 120_000 }, async (t) => {
  const here = await serve(t, { runner: false });
  assert.equal((await here.api("POST", "/agents", agent("bare", { tools: ["read", "write"] }))).status, 201);
  const run = await here.api("POST", "/agents/bare/runs", { input, ...NONE });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const local = await claimOf(t, here.store, run.body.run_id);
  assert.equal((await local.claim()).computer, undefined, "Mode 1: no computer and no shell");
  await refusedClaim(t, here.store, run.body.run_id, /Archil's serverless exec/, { mode: 2 });

  withEnv(t, { AGENTRUN_ARCHIL_REGION: "aws-us-east-1", ARCHIL_API_KEY: "not-a-secret", AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") }, ["AGENTRUN_ARCHIL_S3_URL"]);
  const disk = await serve(t, { runner: false, faux: undefined, accounts: true, openSetup: true });
  assert.equal((await disk.api("POST", "/agents", agent("bare", { tools: ["read", "write"] }))).status, 201);
  refusedStartOf(await disk.api("POST", "/agents/bare/runs", { input, ...NONE }), /Archil's serverless exec/, /egress "none"/);
});

test("a run with egress \"none\" keeps its offline computer where a deny would have moved its shell to Archil's serverless exec; a claim that runs nothing elsewhere starts none, as before", { timeout: 120_000 }, async (t) => {
  const { api, store } = await serve(t, { runner: false });
  const saved = await api("POST", "/agents", agent("screened", { ...desk, tools: ["read"] }));
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const ids = {};
  for (const [name, extra] of [["offline", NONE], ["plain", {}]]) {
    const run = await api("POST", "/agents/screened/runs", { input, ...extra });
    assert.equal(run.status, 202, JSON.stringify(run.body));
    ids[name] = run.body.run_id;
  }
  const deny = { permission: "deny" };
  const turnedOff = { more: { turnedOff: "desktop" } };
  const allDenied = { of: { toolSettings: { desktop: deny, read: deny } } };
  const made = async (runId, options) => {
    const workspace = archilWorkspace(new FakeArchilDisk(), runKey("screened", runId));
    const { record, claim, computer } = await claimOf(t, store, runId, {
      workspace, computer: { kind: "desktop", provider: "modal" }, env: { MODAL_TOKEN_ID: "not-a-secret", MODAL_TOKEN_SECRET: "not-a-secret" },
      mode: 2, epoch: 0, kind: "desktop", readBack: { kind: "sync", epoch: 0 }, ...options, more: { mountDisk: () => "dsk-0000000000000001", ...options.more },
    });
    const answer = await claim();
    try {
      if (options.mode !== 1 && !options.more?.commandsHereOnly && options.more?.turnedOff !== "computer") {
        const run = await runHands(workspace, answer.computer, { mode: 2, context: BACKGROUND_CONTEXT });
        assert.equal(run.shell, runId === ids.offline ? "computer" : "local");
        if (runId === ids.offline) {
          computer.clear();
          await run.executors.bash({ command: "pwd" }, {});
          assert.ok(computer.calls.some(([method]) => method === "process.start"), "bash ran on the offline desktop");
        }
        await run.sweep(async () => true);
      }
    } finally {
      await answer.release();
    }
    return record.created.map((spec) => spec.network);
  };
  for (const [row, options] of [["a later claim, a screen tool denied", turnedOff], ["every tool of it denied", allDenied]]) {
    assert.deepEqual(await made(ids.offline, options), ["none"], row);
    assert.deepEqual(await made(ids.plain, options), [], `${row}: a run that asked for nothing`);
    assert.deepEqual(await made(ids.offline, { ...options, mode: 1, workspace: undefined }), [], `${row}: no shell without the computer`);
    assert.deepEqual(await made(ids.offline, { ...options, more: { ...options.more, commandsHereOnly: true } }), [], `${row}: a pane's box`);
  }
  // Even when dropping the desktop leaves no shell, a later claim must still check the harness.
  await refusedClaim(t, store, ids.offline, /runs programs of its own/, { more: { turnedOff: "desktop", ownPrograms: () => true } });
  assert.deepEqual(await made(ids.offline, { more: { turnedOff: "computer" } }), [], "the claim that only lets a kept computer go");
});

test("a harness that runs programs of its own on this server is refused egress \"none\"; one whose own tools are off here is not", { timeout: 120_000 }, async (t) => {
  // A server using Postgres offers Cursor only when listed. Exercise the egress check on both stores.
  withEnv(t, { AGENTRUN_SERVE_HARNESSES: "pi,cursor" });
  const { api } = await serve(t, { runner: false });
  const created = await api("POST", "/agents", agent("cursory", { ...desk, harness: "cursor" }));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  refusedStartOf(await api("POST", "/agents/cursory/runs", { input, ...NONE }), /cursor/i, /on this server, not on the run's computer/);
  assert.equal((await api("POST", "/agents", agent("plain", desk))).status, 201);
  assert.equal((await api("POST", "/agents/plain/runs", { input, ...NONE })).status, 202);
});

test("a run with egress \"none\" gives its second computer (offload) no network either, whatever the list; a provider that can't make one with none makes none", { timeout: 120_000 }, async (t) => {
  const { PRICES, claimOf: claimWithSecond, heldBy, ledgerOf, stretches, vendor } = await import("./offload-support.mjs");
  const { computerSpecOf } = await import("../dist/workspace/index.js");
  const { api, store, made } = await paneServer(t);
  assert.equal((await made("boxed")).status, 201);
  const run = await api("POST", "/agents/boxed/runs", { input, ...NONE });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const account = vendor();
  const can = account.provider.capabilities;
  const { ledger } = ledgerOf();
  const runId = run.body.run_id;
  const claim = () => claimWithSecond(heldBy(store, { [runId]: { epoch: 1, runner: "runner-1" } }), account, {
    runId, ledger, boxAllow: ["then.example"],
    more: { spec: computerSpecOf({ AGENTRUN_BOX_ALLOW: "now.example" }), ownPrograms: () => false, compute: { ledger, env: PRICES, every: stretches().every } },
  });
  const first = await claim();
  const got = await first.offload.take(4);
  assert.equal(got.ok, true, got.words);
  await first.release();
  assert.deepEqual(account.specs().map((spec) => spec.network), ["none"]);
  account.provider.capabilities = () => ({ ...can(), network: ["open", "allow"] });
  const second = await claim();
  assert.equal((await second.offload.take(4)).ok, false);
  await second.release();
  assert.equal(account.specs().length, 1, "no second computer was asked of the provider");
});

test("a later turn can't widen a run with egress \"none\": a message, a raise or a replay that names an egress is refused in words, and its claim still makes no network", { timeout: 120_000 }, async (t) => {
  const { api, store, made, session, sessionHeaders } = await paneServer(t, { accounts: true });
  assert.equal((await made("boxed")).status, 201);
  const first = await api("POST", "/agents/boxed/runs", { input, ...NONE }, { "idempotency-key": "offline-1" });
  assert.equal(first.status, 202, JSON.stringify(first.body));
  const run = first.body.run_id;
  for (const egress of ["open", "none"]) {
    for (const [method, path, body] of [["POST", `/runs/${run}/messages`, { content: "go on", egress }], ["PATCH", `/runs/${run}`, { max_cost_usd: 5, egress }], ["POST", `/agents/boxed/learning/workflows/answer/revisions/${"a".repeat(64)}/replays`, { egress }]]) {
      // A replay is its owner's alone: the console's session.
      const refused = path.endsWith("/replays") ? await session(method, path, body, sessionHeaders) : await api(method, path, body);
      assert.equal(refused.status, 422, `${method} ${path} ${egress}: ${JSON.stringify(refused.body)}`);
      assert.match(refused.body.error.message, /keeps no field egress/);
    }
  }
  // Nor the start sent again under its key with another egress, or with none.
  for (const other of [{ egress: "open" }, {}]) {
    const again = await api("POST", "/agents/boxed/runs", { input, ...other }, { "idempotency-key": "offline-1" });
    assert.equal(again.body.error?.code, "idempotency_mismatch", JSON.stringify(again.body));
  }
  assert.equal(await networkMade(t, store, run), "none");
});

test("a pane start joins a live pane only when both have the same egress \"none\" or neither does: 409 and nothing made otherwise, the server token's start too", { timeout: 120_000 }, async (t) => {
  const { api, made, runsOf, session, keyHeaders } = await paneServer(t, { accounts: true });
  for (const id of ["listed-pane", "offline-pane"]) assert.equal((await made(id)).status, 201);
  const pane = (id, extra = {}) => api("POST", `/agents/${id}/runs`, { input: { content: "" }, pane: "codex", ...extra });
  const byMember = (id, extra = {}) => session("POST", `/agents/${id}/runs`, { input: { content: "" }, pane: "codex", ...extra }, keyHeaders);
  assert.equal((await pane("listed-pane")).status, 202);
  const offline = await byMember("offline-pane", NONE);
  assert.equal(offline.status, 202, JSON.stringify(offline.body));
  for (const [row, answer] of [
    ["none asked of a listed pane", await pane("listed-pane", NONE)],
    ["none asked of a listed pane, a member", await byMember("listed-pane", NONE)],
    ["a plain start of an offline pane", await pane("offline-pane")],
    ["a plain start of an offline pane, a member", await byMember("offline-pane")],
    ["a plain start with more fields", await pane("offline-pane", { labels: { team: "one" } })],
    ["open asked of an offline pane", await pane("offline-pane", { egress: "open" })],
  ]) {
    assert.equal(answer.status, 409, `${row}: ${JSON.stringify(answer.body)}`);
    assert.equal(answer.body.error.code, "agent_not_runnable", row);
    assert.match(answer.body.error.message, /egress/, row);
  }
  const joined = await byMember("offline-pane", NONE);
  assert.deepEqual([joined.status, joined.body.run_id, joined.body.existing, joined.body.egress], [200, offline.body.run_id, true, "none"], JSON.stringify(joined.body));
  assert.deepEqual([await runsOf("listed-pane"), await runsOf("offline-pane")], [1, 1], "nothing more was made");
});

test("a server token cannot join a live pane after a single failed launch read, even if the next read would succeed", async (t) => {
  const { api, made, runsOf, store } = await paneServer(t);
  assert.equal((await made("live")).status, 201);
  const pane = (extra = {}) => api("POST", "/agents/live/runs", { input: { content: "" }, pane: "codex", ...extra });
  const first = await pane(NONE);
  assert.equal(first.status, 202, JSON.stringify(first.body));
  // serve() returns a separate handle. Call the start on that handle so the failure reaches the join.
  const read = t.mock.method(store.runs, "launch");
  read.mock.mockImplementationOnce(async () => { throw new Error("launch read interrupted"); });
  await assert.rejects(startRun(store, { runBodyIssues: () => [], pinnedOf: () => assert.fail("a failed join read must not prepare a new start") }, { agent: { id: "live" } },
    { input: { content: "" }, pane: "codex" }, { serverToken: true }), (error) => {
    assert.equal(error.status, 503, error.message);
    assert.equal(error.code, "unavailable");
    assert.equal(error.body("request").error.retryable, true);
    return true;
  });
  assert.equal(read.mock.callCount(), 1, "no retry into a join");
  assert.equal(read.mock.calls[0].arguments[0], first.body.run_id);
  assert.equal(await runsOf("live"), 1);
});

test("a start that names no egress never joins a live pane whose egress can't be read, the server token's neither: a retryable 503 and nothing made", { timeout: 120_000 }, async (t) => {
  const { api, made, runsOf, data } = await paneServer(t);
  assert.equal((await made("offline-pane")).status, 201);
  const pane = (extra = {}) => api("POST", "/agents/offline-pane/runs", { input: { content: "" }, pane: "codex", ...extra });
  const offline = await pane(NONE);
  assert.equal(offline.status, 202, JSON.stringify(offline.body));
  const db = await raw(storeFiles.get(data), { timeout: 30_000 });
  const { body: kept } = await db.get("SELECT body FROM run_launch WHERE run_id = ?", offline.body.run_id);
  await db.close();
  // Neither a damaged launch nor an unknown egress can establish what the pane runs with.
  for (const [row, body, status, code] of [
    ["damaged elsewhere", JSON.stringify({ ...JSON.parse(kept), host_scope: 5 }), 503, "unavailable"],
    ["a word nobody knows", JSON.stringify({ ...JSON.parse(kept), egress: "none-v2" }), 503, "unavailable"],
  ]) {
    const writing = await raw(storeFiles.get(data), { timeout: 30_000 });
    await writing.run("UPDATE run_launch SET body = ? WHERE run_id = ?", body, offline.body.run_id);
    await writing.close();
    for (const extra of [{}, { labels: { team: "one" } }]) {
      const answer = await pane(extra);
      assert.deepEqual([answer.status, answer.body.error?.code, answer.body.error?.retryable, answer.body.run_id], [status, code, true, undefined], `${row}: ${JSON.stringify(answer.body)}`);
    }
  }
  assert.equal(await runsOf("offline-pane"), 1, "nothing more was made");
});

test("a kept launch with a word nobody knows makes no computer, as a runner from before egress \"none\" meets it", { timeout: 120_000 }, async (t) => {
  const { api, store, made, data } = await paneServer(t);
  assert.equal((await made("boxed")).status, 201);
  const run = await api("POST", "/agents/boxed/runs", { input });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  await editLaunch(data, run.body.run_id, (body) => ({ ...body, egress: "none-v2" }));
  await refusedClaim(t, store, run.body.run_id, /names an egress this server does not read, so no computer is made for it/);
});

// A made-up provider that takes a folder, holding network none the way it declares: its programs run in a network
// namespace of their own (loopback only, as a hosted computer's do under `computerd init --own-network`, and a Docker
// container's under --network none, which the computer package's tests show of those providers). Its folder is synced by
// this server, over the computer's own channel. The stand-ins outside are on this machine: a name server, a "local
// network" host and the folder's storage, each reached from outside the namespace first.
const NAMESPACE = spawnSync("unshare", ["-Ur", "-n", "true"]).status === 0;
const PROBE = `const dns = require("node:dns"), net = require("node:net");
const [kind, host, at] = process.argv.slice(1);
const done = (text) => { console.log(text); process.exit(0); };
setTimeout(() => done("failed: timed out"), 3000);
if (kind === "lookup") {
  const resolver = new dns.Resolver({ timeout: 1000, tries: 1 });
  resolver.setServers([host]);
  resolver.resolve4(at, (error, found) => done(error ? "failed: " + error.code : "answered: " + found));
} else if (kind === "name") dns.lookup(host, (error, found) => done(error ? "failed: " + error.code : "answered: " + found));
else net.connect({ host, port: Number(at) }).on("connect", () => done("connected")).on("error", (error) => done("failed: " + error.code));`;

/** `argv` run on this machine, its stdout: in a network namespace of its own where `network` is "none". */
const ran = (argv, network, cwd) => new Promise((resolve, reject) => {
  const [command, ...args] = network === "none" ? ["unshare", "-Ur", "-n", ...argv] : argv;
  const child = spawn(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
  let [out, err] = ["", ""];
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (err += chunk));
  child.on("error", reject);
  child.on("close", (code) => resolve({ exitCode: code ?? 1, stdout: Buffer.from(out).toString("base64"), stderr: Buffer.from(err).toString("base64"), timedOut: false, truncated: false }));
});

/** This machine's address as another on its network would reach it, else its loopback. */
const lanAddress = () => Object.values(networkInterfaces()).flat().find((one) => one.family === "IPv4" && !one.internal)?.address ?? "127.0.0.1";

/** A name server at `host` that answers every A question with 192.0.2.7. */
async function nameServer(t, host) {
  const socket = createSocket("udp4");
  socket.on("message", (query, from) => {
    const question = query.subarray(12, query.indexOf(0, 12) + 5);
    const header = Buffer.from([query[0], query[1], 0x81, 0x80, 0, 1, 0, 1, 0, 0, 0, 0]);
    const answer = Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 192, 0, 2, 7]);
    socket.send(Buffer.concat([header, question, answer]), from.port, from.address);
  });
  await new Promise((resolve) => socket.bind(0, host, resolve));
  t.after(() => socket.close());
  return socket.address().port;
}

/** A TCP listener at `host`, and its port. */
async function listener(t, host) {
  const server = createTcpServer((socket) => socket.end());
  await new Promise((resolve) => server.listen(0, host, resolve));
  t.after(() => server.close());
  return server.address().port;
}

test("on a made-up provider that takes a folder, a run with egress \"none\" has its folder attached and saved, and its programs reach nothing", { timeout: 120_000, skip: NAMESPACE ? false : "needs a network namespace (unshare -Ur -n), which this host refuses" }, async (t) => {
  const { api, store, made } = await paneServer(t);
  assert.equal((await made("boxed")).status, 201);
  const run = await api("POST", "/agents/boxed/runs", { input, ...NONE });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  // The run's folder, kept on a stand-in disk, as a server in Mode 2 keeps it.
  const [disk, root] = [new FakeArchilDisk(), runKey("boxed", run.body.run_id)];
  const { record, computer, claim } = await claimOf(t, store, run.body.run_id, {
    workspace: archilWorkspace(disk, root),
    computer: { kind: "sandbox", provider: "daytona" },
    // A Daytona sandbox takes the run's folder by a sync, on a server whose folders are on a disk.
    mode: 2,
    exec: (params, spec, folder) => ran(params.argv, spec.network, folder),
    // No runner claimed it here: the claim is at the run's own epoch, so this server's writes on the folder are its own.
    epoch: 0,
    readBack: { kind: "sync", epoch: 0 },
  });
  disk.files.set(`${root}/given.txt`, Buffer.from("the code to review\n"));
  const answer = await claim();
  assert.deepEqual([record.created[0].network, record.created[0].mount], ["none", { kind: "sync" }]);
  assert.equal(await readFile(join(record.folder, "given.txt"), "utf8"), "the code to review\n", "the folder is in the computer");
  const program = async (...argv) => {
    const result = await computer.client.call("exec.run", { argv });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.value.exitCode, 0, Buffer.from(result.value.stderr, "base64").toString());
    return Buffer.from(result.value.stdout, "base64").toString().trim();
  };
  const probe = (...args) => program(process.execPath, "-e", PROBE, ...args);
  const outside = async (...args) => Buffer.from((await ran([process.execPath, "-e", PROBE, ...args], "open")).stdout, "base64").toString().trim();

  const lan = lanAddress();
  const names = await nameServer(t, "127.0.0.1");
  // A resolver is named by address and port ("host:port"), as dns.Resolver.setServers takes it.
  const resolver = `127.0.0.1:${names}`;
  assert.equal(await outside("lookup", resolver, "review.example"), "answered: 192.0.2.7", "the probe reaches the name server from outside");
  assert.match(await probe("lookup", resolver, "review.example"), /^failed: /, "no DNS query leaves");
  assert.match(await probe("name", "github.com"), /^failed: /, "a host's name does not resolve");
  assert.match(await probe("connect", "169.254.169.254", "80"), /^failed: /, "the metadata address");
  const local = await listener(t, lan);
  assert.equal(await outside("connect", lan, String(local)), "connected");
  assert.match(await probe("connect", lan, String(local)), /^failed: /, "an address of the local network");
  assert.match(await probe("connect", "10.0.0.1", "80"), /^failed: /, "another host of a private network");
  const storage = await listener(t, lan);
  assert.equal(await outside("connect", lan, String(storage)), "connected");
  assert.match(await probe("connect", lan, String(storage)), /^failed: /, "the folder's storage");
  assert.match(await probe("connect", "140.82.112.3", "443"), /^failed: /, "a request to a host");

  await program("sh", "-c", "echo reviewed > verdict.txt");
  await answer.release();
  assert.equal(Buffer.from(disk.files.get(`${root}/verdict.txt`)).toString(), "reviewed\n", "the folder is saved, by the server's own way");
});
