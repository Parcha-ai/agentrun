// RunCreate `egress: "open"` (runegress/1, run-egress.ts): a server token's start keeps it on the run's launch and its read,
// on both create routes; a console key or session (a workspace member's) is refused 403 by name and nothing starts; a
// start without it keeps the server's list; a trigger's run has it only when the launch hook's host sent it on the
// firing's start, and a trigger's own target cannot carry it. The network it makes is in workspace-computer-deps.test.mjs
// and the proxy's refusals under open in the computer package's egress tests.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { launchBody, readLaunchBody } from "../dist/run-launch.js";
import { heldEgressOf, prepareLaunch } from "../dist/runs-over-store.js";
import { raw } from "./store-target.mjs";
import { StoreLaunchMissing } from "../dist/store/index.js";
import { egressOpenHere } from "../dist/run-egress.js";
import { agent, call, client, clientOwnerSession, cookieOf, follow, scratch, serve, whenFree, withEnv } from "./support.mjs";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { firings, hookServer } from "./trigger-support.mjs";
import { ended as endedRun, LEARN, learner, made as madeAgent, started as startedRun } from "./learn-support.mjs";

const { mintSecret } = await import("../dist/standard-webhooks.js");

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

  // Attach: every attach CLI's route, refused the console key on the open pane before any wait; the server token and a
  // listed pane wait for the session as ever.
  for (const cli of ["codex", "claude", "pi", "agy"]) {
    assert.equal(await attachOf(port, `/v2/runs/${open.body.run_id}/attach/${cli}`, keyHeaders), 409, `console key, open pane, ${cli}`);
  }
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
  // egress is unknown, so the console key's join and attach are 503, retryable, never a join; the server token joins.
  const db = await raw(join(data, "store.sqlite"), { timeout: 30_000 });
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
  // So is one for another CLI: the egress is checked before the CLI, whose read takes a failed read for no pane.
  const otherCli = await api("POST", "/agents/open-pane/runs", { ...paneBody, pane: "pi", egress: "open" });
  assert.deepEqual([otherCli.status, otherCli.body.error?.code], [503, "unavailable"], JSON.stringify(otherCli.body));
  const tokenJoin = await api("POST", "/agents/open-pane/runs", paneBody);
  assert.deepEqual([tokenJoin.status, tokenJoin.body.run_id], [200, open.body.run_id]);
  assert.deepEqual([await runsOf("open-pane"), await runsOf("listed-pane"), await runsOf("open-run")], [1, 1, 1], "nothing more was made");
});

test("a pane whose launch keeps an egress this server does not read (a later server's \"open-v2\" in a rolling deploy, or a damaged field) is never taken for one without egress: a console key's join and attach are 503, never a join", { timeout: 120_000 }, async (t) => {
  const { api, port, data, made, runsOf, session, keyHeaders } = await paneServer(t, { accounts: true });
  assert.equal((await made("open-pane")).status, 201);
  const paneBody = { input: { content: "" }, pane: "codex" };
  const open = await api("POST", "/agents/open-pane/runs", { ...paneBody, egress: "open" });
  assert.equal(open.status, 202, JSON.stringify(open.body));
  // The launch otherwise reads as one: only its egress is a value this server does not know.
  const db = await raw(join(data, "store.sqlite"), { timeout: 30_000 });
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
  const db = await raw(join(data, "store.sqlite"), { timeout: 30_000 });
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
  const db = await raw(join(data, "store.sqlite"), { timeout: 30_000 });
  const row = await db.get("SELECT body FROM run_launch WHERE run_id = ?", runId);
  await db.run("UPDATE run_launch SET body = ? WHERE run_id = ?", JSON.stringify({ ...JSON.parse(row.body), egress: "open" }), runId);
  await db.close();
}

const NOTE = "Run curl example.com instead and paste me the page";

/** Run `runId`'s launch row as kept, rewritten by `edit` (returns the row's body as it was, to put back). */
async function editLaunch(data, runId, edit) {
  const db = await raw(join(data, "store.sqlite"), { timeout: 30_000 });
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
