// The harnesses a server offers (harness-allow.ts): AGENTRUN_SERVE_HARNESSES, a comma list of harness ids, trimmed and
// case-folded; unset, every harness, less the ones off on a server that serves others (serves-others.ts servesOthers):
// opencode, goose, cursor, antigravity and agy. A list that names them offers them there. Set to nothing it refuses the start.
//
// A harness not offered is refused 409 harness_not_allowed, naming the harness and never the list, before anything is
// queued: an agent's create and save, a template's apply and its plan, a revision made current, an inline run, a run's
// start, a held run's start, a message to a run and a trigger's firing. What is stored stays readable and deletable, and
// capabilities list only the harnesses offered. Each runner reads its own environment at every claim: a run queued before
// the list was set, or under a server whose list differs, is refused at the claim, for good, before OpenCode starts (no
// process, no scratch folder). A runner in its own process, or one holding the store's URL or a runner's supervisor
// role, counts as serving others; a runner beside a server takes the server's facts, its public URL included.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { agent, follow, scratch, scratchDir, serve, withEnv } from "./support.mjs";
import { stranger } from "./fixtures/stranger.mjs";

/** The module under test, or undefined before it exists (the red run, where the routes and runners are still tried). */
const allow = await import("../dist/harness-allow.js").catch(() => undefined);
const { runnerBeside } = await import("../dist/runner/beside.js");

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const SECRETS = new URL("../dist/secrets.js", import.meta.url).href;
const RUNNER_MAIN = new URL("../dist/runner/main.js", import.meta.url).href;
const HARNESS_LOOPS = new URL("../dist/runner/harness-loops.js", import.meta.url).href;
const STAND_IN = new URL("./fixtures/fake-opencode-serve.mjs", import.meta.url);
const LIST = "AGENTRUN_SERVE_HARNESSES";
/** The hosted service's list, as its operator sets it. */
const HOSTED = "pi,claude-agent,codex";
/** The gateway's key in these tests: no real one. */
const GATEWAY_KEY = `not-a-secret-${"gateway"}`;
/** A hosted runner's environment by name: a store URL (no credentials in it), its supervisor's role, one run at a time;
 *  no API-only, no public URL. */
const RUNNER_SHAPE = { AGENTRUN_STORE_URL: "postgres://db.invalid:5432/agentrun", AGENTRUN_SUPERVISOR_ROLE: "runner", AGENTRUN_MAX_RUNS: "1" };
/** The harnesses off by default on a server that serves others. */
const OFF = ["opencode", "goose", "cursor", "antigravity", "agy"];
/** An API-only server's tokens here: a backend's, scoped to a workspace, and its operator's. No real ones. */
const SCOPED = `fake-test-key-${"scoped"}-0123456789abcdef`;
const OPERATOR = `fake-test-key-${"operator"}-0123456789abcdef`;
const OTHER = `fake-test-key-${"other"}-0123456789abcdef`;
const withHeaders = (server, headers) => (method, path, body) => server.api(method, path, body, headers);
const PUBLIC = "https://agentrun.example.com";
/** A refusal's words, the same whether a list or the drop left the harness out: they reach API callers and stored trigger
 *  errors, so they name the harness and never the setting. They point to no list: the set offered can change before a
 *  capabilities read shows it. */
const notOffered = (harness) => `Harness ${harness} is not offered on this server.`;
/** A runner's refusal of its claim, by its own list or its own facts, as the run's failed end keeps it: the runner's, not
 *  the server's, which can still offer the harness. */
const runnerRefused = (harness) => `Harness ${harness} is not run by the runner that claimed this run.`;

/** `answer` is a 409 harness_not_allowed for `harness`, in notOffered's words, naming no setting, list or path. */
function refused(answer, harness) {
  assert.equal(answer.status, 409, JSON.stringify(answer.body));
  assert.equal(answer.body.error?.code, "harness_not_allowed", JSON.stringify(answer.body));
  assert.equal(answer.body.error.message, notOffered(harness));
  assert.doesNotMatch(JSON.stringify(answer.body), new RegExp(LIST), "the setting's name is not in the answer");
  assert.equal(answer.body.error.retryable, false);
  assert.equal(answer.body.error.details?.harness, harness, JSON.stringify(answer.body));
  assert.doesNotMatch(JSON.stringify(answer.body), /pi,claude-agent|claude-agent,codex|\/home\/|\/tmp\//, "no setting's value and no path");
}

/** serve's gateway on loopback: each Responses request answered at once with one line and its usage. */
async function gateway(t) {
  const server = createServer(async (req, res) => {
    if (stranger(req, res, { own: (path) => path.startsWith("/v1/") })) return;
    for await (const _chunk of req);
    const events = [{ type: "response.output_text.delta", delta: "OpenCode answered." }, { type: "response.completed", response: { usage: { input_tokens: 10, output_tokens: 10 } } }];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve)); // key-gate: loopback-rule the test's own gateway
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`; // key-gate: loopback-rule the test's own gateway
}

/** OpenCode's stand-in, behind a fake OpenCode that first adds a line to `marker`: the marker says OpenCode was started,
 *  and its lines how often (starts). Its env
 *  (the stand-in's and the gateway's), set in this process for the test, and returned for a process of its own. */
async function fakeOpenCode(t) {
  const dir = await scratch(t);
  const marker = join(dir, "opencode-started");
  const fake = join(dir, "fake-opencode.mjs");
  writeFileSync(fake, `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(marker)}, String(process.pid) + "\\n");\nawait import(${JSON.stringify(STAND_IN.href)});\n`);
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

/** How often the fake OpenCode behind `marker` was started. */
const starts = (marker) => (existsSync(marker) ? readFileSync(marker, "utf8").split("\n").filter(Boolean).length : 0);

const MANIFEST = `---
name: coder
version: 1.0.0
description: Writes code.
harness: [opencode]
tools: []
---
Write the code.
`;

/** A templates folder with the opencode package `coder`. */
async function templates(t) {
  const root = join(await scratch(t), "templates");
  mkdirSync(join(root, "coder"), { recursive: true });
  writeFileSync(join(root, "coder", "agent.md"), MANIFEST);
  return root;
}

const INLINE = (harness) => ({ external: { source: "backend", kind: "expert", id: `${harness}-1`, version: 1 }, definition: { name: "Coder", instructions: "Write the code.", skills: [], tools: [], harness }, input: { content: "Write it." } });

// ---- The list and the drop, as functions.

test("the list: a comma list, each id trimmed and case-folded, blanks between commas skipped; unset is undefined; set to nothing or blanks alone it throws, naming the setting", () => {
  assert.ok(allow, "harness-allow.js exists");
  assert.equal(allow.SERVE_HARNESSES_ENV, LIST);
  assert.deepEqual([...allow.OFF_WHEN_SERVING_OTHERS], OFF);
  assert.ok(Object.isFrozen(allow.OFF_WHEN_SERVING_OTHERS));
  assert.equal(allow.listedHarnesses({}), undefined);
  assert.deepEqual([...allow.listedHarnesses({ [LIST]: " Pi , CLAUDE-AGENT,,codex , " })], ["pi", "claude-agent", "codex"]);
  assert.deepEqual([...allow.listedHarnesses({ [LIST]: "no-such-harness" })], ["no-such-harness"], "an id no harness has offers nothing more");
  for (const blank of ["", " ", ",", " , ,\t"]) {
    assert.throws(() => allow.listedHarnesses({ [LIST]: blank }), (error) => error instanceof allow.HarnessListInvalid && error.message.includes(LIST) && !error.message.includes(JSON.stringify(blank)), JSON.stringify(blank));
    assert.throws(() => allow.harnessAllow({ [LIST]: blank }, false), allow.HarnessListInvalid);
  }
});

test("the drop: unset, a server that serves others drops opencode, goose, cursor, antigravity and agy, and one that serves its owner drops none; a list overrides the drop either way", () => {
  assert.ok(allow, "harness-allow.js exists");
  const ids = ["pi", "claude-agent", "codex", ...OFF];
  const offered = (env, servesOthers) => allow.allowedOnly(allow.harnessAllow(env, servesOthers), ids, (id) => id);
  assert.deepEqual(offered({}, true), ["pi", "claude-agent", "codex"]);
  assert.deepEqual(offered({}, false), ids);
  assert.deepEqual(offered({ [LIST]: HOSTED }, false), ["pi", "claude-agent", "codex"], "a list on a server of its owner");
  assert.deepEqual(offered({ [LIST]: "opencode,Goose" }, true), ["opencode", "goose"], "a list that names the dropped ones offers them");
  assert.equal(allow.harnessRefusal(allow.harnessAllow({}, true), "OpenCode"), notOffered("OpenCode"), "case-folded where it is checked; the drop's words are the list's");
  assert.doesNotMatch(allow.harnessRefusal(allow.harnessAllow({}, true), "opencode"), new RegExp(LIST), "the drop's refusal never names the setting");
  assert.equal(allow.harnessRefusal(allow.harnessAllow({ [LIST]: HOSTED }, true), "goose"), notOffered("goose"));
  assert.equal(allow.harnessRefusal(allow.harnessAllow({ [LIST]: HOSTED }, true), "Codex"), undefined);
});

// ---- The server.

test("the hosted service's list (pi, claude-agent, codex; spaced and cased as a person types it): opencode, goose, cursor and antigravity are refused at create, save, a template's apply and its plan, and an inline run; pi, claude-agent and codex are made; capabilities list only those offered", { timeout: 90_000 }, async (t) => {
  withEnv(t, { [LIST]: " Pi, claude-agent , CODEX" });
  const server = await serve(t, { publicUrl: PUBLIC, templates: await templates(t), harnessRecipes: ["antigravity"], runner: false });
  const { api } = server;
  for (const harness of OFF) {
    refused(await api("POST", "/agents", agent(`a-${harness}`, { harness })), harness);
    assert.equal((await api("GET", `/agents/a-${harness}`)).status, 404, `no ${harness} agent saved`);
  }
  // A harness no build knows is not a harness off here: 422 on definition.harness, listing the ones a definition may name.
  const unknown = await api("POST", "/agents", agent("a-nonesuch", { harness: "nonesuch" }));
  assert.equal(unknown.status, 422, JSON.stringify(unknown.body));
  const issue = unknown.body.error?.fields?.find((one) => one.field === "definition.harness");
  assert.equal(issue?.reason, "not_an_option", JSON.stringify(unknown.body));
  assert.match(issue.message, /definition\.harness is one of .*\bpi\b/, issue.message);
  for (const harness of ["pi", "claude-agent", "codex"]) {
    const made = await api("POST", "/agents", agent(`a-${harness}`, { harness }));
    assert.equal(made.status, 201, `${harness}: ${JSON.stringify(made.body)}`);
  }
  const { definition } = (await api("GET", "/agents/a-pi")).body;
  for (const harness of OFF) refused(await api("PUT", "/agents/a-pi/definition", { definition: { ...definition, harness } }), harness);
  assert.equal((await api("GET", "/agents/a-pi")).body.definition.harness, "pi", "the saved definition is kept");

  refused(await api("POST", "/templates/coder/apply", { parameters: {} }), "opencode");
  refused(await api("POST", "/templates/coder/apply", { parameters: {}, dry_run: true }), "opencode");
  for (const harness of OFF) refused(await api("POST", "/runs", INLINE(harness)), harness);
  assert.deepEqual((await api("GET", "/runs")).body.runs, [], "no run made");

  const caps = (await api("GET", "/capabilities")).body;
  const ids = caps.harnesses.map((offer) => offer.id);
  assert.ok(ids.includes("pi"), ids.join(","));
  assert.deepEqual(ids.filter((id) => !["pi", "claude-agent", "codex"].includes(id)), [], "only the listed harnesses");
  for (const list of [caps.features.mcp_client.harnesses, caps.features.harness_keys?.harnesses ?? []]) assert.deepEqual(list.filter((id) => !["pi", "claude-agent", "codex"].includes(id)), [], JSON.stringify(list));
});

const SERVES_OTHERS = [
  ["API-only", { apiOnly: true, tokens: [{ id: "v2", token: SCOPED }, { id: "ops", token: OPERATOR }], workspaceTokens: ["v2"] }, (server) => withHeaders(server, { authorization: `Bearer ${SCOPED}`, "agentrun-workspace": "org:acme.one_1" })],
  ["public-URL", { publicUrl: PUBLIC }, (server) => server.api],
  ["non-loopback", { host: "0.0.0.0" }, (server) => server.api],
  ["two API tokens", { tokens: [{ id: "a", token: OPERATOR }, { id: "b", token: OTHER }] }, (server) => server.api],
  // A loopback server whose runs run on runners in processes of their own (--no-runner).
  ["runners-apart", { runnerApart: true }, (server) => server.api],
];

for (const [shape, options, clientOf] of SERVES_OTHERS) {
  test(`${shape}, the list unset: opencode, goose, cursor and antigravity are refused 409, the harness named and never ${LIST}; pi is made`, { timeout: 60_000 }, async (t) => {
    const api = clientOf(await serve(t, { ...options, harnessRecipes: ["antigravity"], runner: false }));
    for (const harness of OFF) refused(await api("POST", "/agents", agent(`a-${harness}`, { harness })), harness);
    assert.equal((await api("POST", "/agents", agent("helper", { harness: "pi" }))).status, 201);
  });
}

test(`a public-URL server whose list names opencode and antigravity makes agents on them: the list overrides the drop`, { timeout: 60_000 }, async (t) => {
  withEnv(t, { [LIST]: "pi,opencode,antigravity" });
  const { api } = await serve(t, { publicUrl: PUBLIC, harnessRecipes: ["antigravity"], runner: false });
  for (const harness of ["opencode", "antigravity"]) assert.equal((await api("POST", "/agents", agent(`a-${harness}`, { harness }))).status, 201, harness);
  refused(await api("POST", "/agents", agent("a-goose", { harness: "goose" })), "goose");
});

/** The fields of the first harness_offers line a server started with `options` logs. */
async function offersLine(options) {
  const lines = [];
  await serve(options.t, { ...options.serve, runner: false, log: (line) => lines.push(line) });
  for (let i = 0; i < 250 && !lines.some((line) => line.includes("event=harness_offers")); i++) await sleep(20);
  const line = lines.find((line) => line.includes("event=harness_offers"));
  assert.ok(line, "a harness_offers line");
  return Object.fromEntries([...line.matchAll(/([a-z_]+)=("[^"]*"|\S+)/g)].map(([, k, v]) => [k, v.replace(/^"|"$/g, "")]));
}

test("the operator's log names the harnesses off for serving others and the setting that offers them, which the API's refusal never names; with the list set, or serving its owner, it names none", { timeout: 90_000 }, async (t) => {
  withEnv(t, {}, [LIST]);
  const off = await offersLine({ t, serve: { publicUrl: PUBLIC } });
  assert.deepEqual(off.off_serving_others.split(","), OFF);
  assert.equal(off.offered_by, LIST);
  const own = await offersLine({ t, serve: {} });
  assert.equal(own.off_serving_others, undefined, "a server of its owner drops none");
  process.env[LIST] = `${HOSTED},agy`;
  const listed = await offersLine({ t, serve: { publicUrl: PUBLIC } });
  assert.equal(listed.off_serving_others, undefined, "a list replaces the drop");
});

test("a pane is its CLI's harness: on a public-URL server, the list unset, a pi agent's agy pane is refused at its start, naming agy; its pi pane is not refused for its harness; with agy listed, the agy pane passes that check", { timeout: 90_000 }, async (t) => {
  withEnv(t, { AGENTRUN_EXPERIMENTAL_CODEX_TUI: "1" }, [LIST, "AGENTRUN_EXPERIMENTAL_CODEX_TUI"]);
  const { api } = await serve(t, { publicUrl: PUBLIC, runner: false });
  const made = await api("POST", "/agents", { definition: { id: "pi-box", version: 1, name: "pi-box", instructions: "Be brief.", harness: "pi", computers: [{ kind: "sandbox", provider: "e2b" }] } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const start = (pane) => api("POST", "/agents/pi-box/runs", { input: { content: "hi" }, pane });
  const agy = await start("agy");
  assert.equal(agy.status, 409, JSON.stringify(agy.body));
  assert.equal(agy.body.error.code, "harness_not_allowed");
  assert.equal(agy.body.error.message, notOffered("agy"));
  const pi = await start("pi");
  assert.notEqual(pi.body?.error?.code, "harness_not_allowed", JSON.stringify(pi.body));
  process.env[LIST] = `${HOSTED},agy`;
  const listed = await start("agy");
  assert.notEqual(listed.body?.error?.code, "harness_not_allowed", JSON.stringify(listed.body));
});

test("a pane's claim is its CLI's harness too: where agy is off, a runner refuses an agy pane of a pi agent on both claim paths, harness_not_allowed naming agy, before anything of the run is made; listed, it passes that check", async () => {
  const { resolveRunnerLoop } = await import(HARNESS_LOOPS);
  const { staysInRunner } = await import("../dist/runner/run-child-host.js");
  const serverFacts = () => ({ publicUrl: PUBLIC, runner: { placement: "beside" } });
  const launch = { input: { content: "" }, pane: "agy" };
  const refused = (e) => e.name === "ClaimRefused" && e.message === `harness_not_allowed: ${runnerRefused("agy")}`;
  await assert.rejects(resolveRunnerLoop({ env: {}, serverFacts })("pi", launch, "run-1"), refused);
  await assert.rejects(staysInRunner({ env: {}, serverFacts }, "pi", launch, "run-1", { kind: "none" }), refused);
  const listed = { env: { [LIST]: "pi,agy" }, serverFacts };
  for (const claim of [resolveRunnerLoop(listed)("pi", launch, "run-1"), staysInRunner(listed, "pi", launch, "run-1", { kind: "none" })]) {
    const error = await claim.then(() => undefined, (e) => e);
    assert.ok(!refused(error ?? {}), String(error?.message));
  }
});

test("a public-URL server, the list unset: an SDK agent naming opencode is refused at its save like any other agent; one naming no harness is made", { timeout: 60_000 }, async (t) => {
  const { api } = await serve(t, { publicUrl: PUBLIC, runner: false });
  const sdkAgent = (id, extra = {}) => ({ definition: { id, name: id, instructions: "Keep the policy.", sdk: { runtime: "claude-agent-sdk" }, tools: [], ...extra } });
  refused(await api("POST", "/agents", sdkAgent("sdk-opencode", { harness: "opencode" })), "opencode");
  assert.equal((await api("GET", "/agents/sdk-opencode")).status, 404, "no agent saved");
  const made = await api("POST", "/agents", sdkAgent("sdk-plain"));
  assert.equal(made.status, 201, JSON.stringify(made.body));
});

for (const blank of ["", " , "]) {
  test(`a server started with its list set to ${JSON.stringify(blank)} is refused, naming the setting`, async (t) => {
    withEnv(t, { [LIST]: blank });
    await assert.rejects(serve(t, { runner: false }), (error) => error.name === "HarnessListInvalid" && error.message.includes(LIST));
  });
}

/** A listener of the test's own on `host`, handed to the server (ServeOptions.listener). */
async function listener(t, host) {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, host, resolve));
  t.after(() => new Promise((resolve) => (server.listening ? server.close(() => resolve()) : resolve())));
  return server;
}
const resolvesTo = (addresses) => async () => addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));

test("a server named localhost (resolving to loopback) whose listener is bound to every interface serves others: the drop applies, and capabilities drop opencode", { timeout: 60_000 }, async (t) => {
  const hostLookup = resolvesTo(["127.0.0.1"]); // key-gate: loopback-rule localhost's usual answer
  const { api } = await serve(t, { host: "localhost", hostLookup, listener: await listener(t, "0.0.0.0"), runner: false });
  refused(await api("POST", "/agents", agent("coder", { harness: "opencode" })), "opencode");
  assert.equal((await api("GET", "/capabilities")).body.harnesses.some((offer) => offer.id === "opencode"), false);
});

test("the same, its listener bound to loopback: opencode and antigravity agents are made, and capabilities list opencode", { timeout: 60_000 }, async (t) => {
  await fakeOpenCode(t);
  const hostLookup = resolvesTo(["127.0.0.1"]); // key-gate: loopback-rule localhost's usual answer
  const { api } = await serve(t, { host: "localhost", hostLookup, listener: await listener(t, "127.0.0.1"), harnessRecipes: ["antigravity"], runner: false }); // key-gate: loopback-rule the test's own loopback listener
  for (const harness of ["opencode", "antigravity"]) assert.equal((await api("POST", "/agents", agent(`a-${harness}`, { harness }))).status, 201, harness);
  assert.equal((await api("GET", "/capabilities")).body.harnesses.some((offer) => offer.id === "opencode"), true);
});

test("loopback, on its own machine, the list unset: antigravity is made, and an opencode agent deploys and runs: OpenCode starts", { timeout: 90_000 }, async (t) => {
  const { marker } = await fakeOpenCode(t);
  const recipes = await serve(t, { harnessRecipes: ["antigravity"], runner: false });
  assert.equal((await recipes.api("POST", "/agents", agent("agy", { harness: "antigravity" }))).status, 201);
  await recipes.stop();
  const { api } = await serve(t, { faux: undefined });
  const offer = (await api("GET", "/capabilities")).body.harnesses.find((one) => one.id === "opencode");
  assert.equal(offer?.available, true, JSON.stringify(offer));
  assert.equal((await api("POST", "/agents", agent("coder", { harness: "opencode" }))).status, 201);
  const run = await api("POST", "/agents/coder/runs", { input: { content: "Say what you did." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const { last } = await follow(api, run.body.run_id, ["completed", "failed"], { deadlineMs: 60_000 });
  assert.equal(last.status, "completed", JSON.stringify((await api("GET", `/runs/${run.body.run_id}`)).body));
  assert.ok(existsSync(marker), "the fake OpenCode was started");
});

test("what was stored on opencode before the list was set stays listable, readable and deletable; its revision is not made current, its agent starts no run, its run takes no message, and its schedule's firing starts none", { timeout: 120_000 }, async (t) => {
  await fakeOpenCode(t);
  const first = await serve(t, { runner: false });
  for (const id of ["coder", "other"]) assert.equal((await first.api("POST", "/agents", agent(id, { harness: "opencode" }))).status, 201);
  const queued = await first.api("POST", "/agents/coder/runs", { input: { content: "Say what you did." } });
  assert.equal(queued.status, 202, JSON.stringify(queued.body));
  const created = await first.api("POST", "/triggers", { name: "hourly", source: { kind: "schedule", every_s: 3600 }, target: { kind: "start_run", agent_id: "other", input: { content: "Say what you did." }, max_cost_usd: 0.5 } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const { definition } = (await first.api("GET", "/agents/coder")).body;
  assert.equal((await first.api("PUT", "/agents/coder/definition", { definition: { ...definition, version: undefined, harness: "pi" } })).status, 200);
  await first.stop();

  withEnv(t, { [LIST]: HOSTED });
  const { api } = await serve(t, { data: first.data, runner: false });
  const coder = await api("GET", "/agents/coder");
  assert.equal(coder.status, 200, JSON.stringify(coder.body));
  const listed = await api("GET", "/agents/coder/revisions");
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  const older = listed.body.revisions.find((one) => one.definition.harness === "opencode");
  assert.ok(older, JSON.stringify(listed.body));
  refused(await api("POST", "/agents/coder/current", { revision: older.revision }), "opencode");
  assert.equal((await api("GET", "/agents/coder")).body.definition.harness, "pi", "the current revision is kept");

  const other = await api("GET", "/agents/other");
  assert.equal(other.body.definition.harness, "opencode", JSON.stringify(other.body));
  refused(await api("POST", "/agents/other/runs", { input: { content: "Say what you did." } }), "opencode");
  refused(await api("POST", `/runs/${queued.body.run_id}/messages`, { content: "go on" }), "opencode");
  assert.equal((await api("GET", `/runs/${queued.body.run_id}`)).status, 200, "the queued run is readable");

  const fired = await api("POST", `/triggers/${created.body.id}/fire`, undefined, { "idempotency-key": "by-hand-1" });
  assert.ok(fired.status < 500, JSON.stringify(fired.body));
  let firing;
  for (const end = Date.now() + 30_000; !firing; await sleep(100)) {
    firing = (await api("GET", `/triggers/${created.body.id}/firings`)).body.firings?.find((one) => one.status !== "pending");
    assert.ok(firing || Date.now() < end, "the firing ends");
  }
  assert.notEqual(firing.status, "started", JSON.stringify(firing));
  assert.equal(firing.run_id ?? null, null, JSON.stringify(firing));
  assert.ok(JSON.stringify(firing).includes(notOffered("opencode")), JSON.stringify(firing));
  assert.deepEqual((await api("GET", "/runs")).body.runs.map((run) => run.run_id ?? run.id), [queued.body.run_id], "no run made");

  assert.equal((await api("POST", "/agents/other/archive")).status, 200);
  const dropped = await api("DELETE", "/agents/other");
  assert.ok(dropped.status < 300, JSON.stringify(dropped.body));
});

// Two paths an outside review of this change walked that the tests above did not: a message_run trigger's firing, and a
// held run's start. Each is refused where it is admitted, not left to the claim.

/** An opencode run completed on a loopback server with its runner in process (OpenCode started once), the server stopped. */
async function completedOpenCodeRun(t) {
  const { marker } = await fakeOpenCode(t);
  const first = await serve(t, { faux: undefined });
  assert.equal((await first.api("POST", "/agents", agent("coder", { harness: "opencode" }))).status, 201);
  const run = await first.api("POST", "/agents/coder/runs", { input: { content: "Say what you did." }, max_cost_usd: 0.5 });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const { last } = await follow(first.api, run.body.run_id, ["completed", "failed"], { deadlineMs: 60_000 });
  assert.equal(last.status, "completed", JSON.stringify((await first.api("GET", `/runs/${run.body.run_id}`)).body));
  assert.equal(starts(marker), 1, "OpenCode started once on loopback");
  await first.stop();
  return { marker, data: first.data, runId: run.body.run_id };
}

for (const [shape, options] of [["a public URL", { publicUrl: PUBLIC }], ["every interface", { host: "0.0.0.0" }]]) {
  test(`a message_run trigger on an opencode run completed on loopback, fired once the same data is served on ${shape}, the list unset: the firing fails harness_not_allowed and OpenCode does not start again`, { timeout: 150_000 }, async (t) => {
    const done = await completedOpenCodeRun(t);
    const { api } = await serve(t, { ...options, data: done.data, faux: undefined });
    const created = await api("POST", "/triggers", { name: "poke", source: { kind: "schedule", every_s: 3600 }, target: { kind: "message_run", run_id: done.runId, input: { content: "Again." } } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const fired = await api("POST", `/triggers/${created.body.id}/fire`, undefined, { "idempotency-key": "poke-1" });
    assert.ok(fired.status < 500, JSON.stringify(fired.body));
    let firing;
    for (const end = Date.now() + 30_000; !firing; await sleep(100)) {
      firing = (await api("GET", `/triggers/${created.body.id}/firings`)).body.firings?.find((one) => one.status !== "pending");
      assert.ok(firing || Date.now() < end, "the firing ends");
    }
    assert.equal(firing.status, "failed", JSON.stringify(firing));
    assert.match(JSON.stringify(firing), /harness_not_allowed/);
    assert.doesNotMatch(JSON.stringify(firing), new RegExp(LIST), "the stored error never names the setting");
    await sleep(1_500);
    assert.equal(starts(done.marker), 1, "OpenCode never starts again");
  });

  test(`an opencode run made held on loopback (a desktop agent), started once the same data is served on ${shape}, the list unset: 409 harness_not_allowed, and OpenCode never starts`, { timeout: 150_000 }, async (t) => {
    const { marker } = await fakeOpenCode(t);
    const first = await serve(t, { runner: false });
    const made = await first.api("POST", "/agents", agent("coder", { harness: "opencode", computers: [{ kind: "desktop", provider: "faux-desktop" }] }));
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const held = await first.api("POST", "/agents/coder/runs", { input: { content: "Say what you did." }, hold: true, max_cost_usd: 0.5 });
    assert.ok(held.status < 300, JSON.stringify(held.body));
    await first.stop();
    const { api } = await serve(t, { ...options, data: first.data, faux: undefined });
    refused(await api("POST", `/runs/${held.body.run_id}/start`, {}), "opencode");
    await sleep(1_500);
    assert.equal(starts(marker), 0, "OpenCode never starts");
  });
}

// ---- The runner.

/** A loopback server with no runner, an opencode agent and its run queued there: what a runner on the same data claims. */
async function queuedOpenCodeRun(t, { list } = {}) {
  const opencode = await fakeOpenCode(t);
  if (list !== undefined) withEnv(t, { [LIST]: list });
  const server = await serve(t, { runner: false });
  assert.equal((await server.api("POST", "/agents", agent("coder", { harness: "opencode" }))).status, 201);
  const run = await server.api("POST", "/agents/coder/runs", { input: { content: "Say what you did." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  return { ...opencode, server, runId: run.body.run_id };
}

/** The queued run failed harness_not_allowed for good, in runnerRefused's words: OpenCode never started and no scratch folder
 *  was laid. */
async function refusedAtClaim({ server, runId, marker }) {
  const { last } = await follow(server.api, runId, ["completed", "failed", "cancelled"], { deadlineMs: 60_000 });
  const ended = (await server.api("GET", `/runs/${runId}`)).body;
  assert.equal(last.status, "failed", JSON.stringify(ended));
  assert.equal(ended.error?.code, "harness_not_allowed", JSON.stringify(ended));
  assert.equal(ended.error.retryable, false, JSON.stringify(ended));
  assert.equal(ended.error.message, runnerRefused("opencode"), JSON.stringify(ended));
  assert.equal(existsSync(marker), false, "OpenCode never started");
  assert.equal(existsSync(scratchDir(server.data, runId)), false, "no scratch folder was laid for the run");
}

const LOOPBACK_FACTS = () => ({ host: "127.0.0.1", runner: { placement: "beside" } }); // key-gate: loopback-rule a server on loopback, the runner beside it

test("a run queued before the list was set is refused at the claim by a runner whose environment has the list", { timeout: 90_000 }, async (t) => {
  const queued = await queuedOpenCodeRun(t);
  const runner = await runnerBeside(queued.server.data, { env: { ...process.env, [LIST]: HOSTED }, serverFacts: LOOPBACK_FACTS });
  t.after(() => runner.close());
  await refusedAtClaim(queued);
});

test("a runner whose list differs from its server's reads its own: the server queued the run, the runner refuses its claim", { timeout: 90_000 }, async (t) => {
  const queued = await queuedOpenCodeRun(t, { list: "pi,opencode" });
  const runner = await runnerBeside(queued.server.data, { env: { ...process.env, [LIST]: "pi" }, serverFacts: LOOPBACK_FACTS });
  t.after(() => runner.close());
  await refusedAtClaim(queued);
});

for (const [shape, serverFacts] of [
  ["has a public URL", () => ({ host: "127.0.0.1", publicUrl: PUBLIC, runner: { placement: "beside" } })], // key-gate: loopback-rule a loopback server with a public URL
  ["listens on every interface", () => ({ host: "0.0.0.0", runner: { placement: "beside" } })],
  ["is bound past loopback", () => ({ host: "127.0.0.1", bound: ["0.0.0.0"], runner: { placement: "beside" } })], // key-gate: loopback-rule a host on loopback bound past it
  ["holds the store's URL", () => ({ host: "127.0.0.1", storeUrl: RUNNER_SHAPE.AGENTRUN_STORE_URL, runner: { placement: "beside" } })], // key-gate: loopback-rule a loopback server on a store URL
]) {
  test(`a runner in the process of a server that ${shape}, the list unset, refuses the claim of an opencode run before OpenCode starts`, { timeout: 90_000 }, async (t) => {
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

// A guard of the test's own: the fake OpenCode, on a runner beside a loopback server given its facts, is started (so an
// absent marker above means OpenCode never started, not a fake that never writes it).
test("a runner beside its loopback server, given its facts, runs an opencode claim: the fake OpenCode starts", { timeout: 90_000 }, async (t) => {
  const queued = await queuedOpenCodeRun(t);
  const runner = await runnerBeside(queued.server.data, { env: process.env, serverFacts: queued.server.serverFacts });
  t.after(() => runner.close());
  const { last } = await follow(queued.server.api, queued.runId, ["completed", "failed", "cancelled"], { deadlineMs: 60_000 });
  assert.equal(last.status, "completed", JSON.stringify((await queued.server.api("GET", `/runs/${queued.runId}`)).body));
  assert.ok(existsSync(queued.marker), "the fake OpenCode was started");
});

/** The CLI's runner on `data`, in a process of its own with `own` over a bare environment (none of AGENTRUN_API_ONLY,
 *  AGENTRUN_PUBLIC_URL or RENDER_EXTERNAL_URL): its output so far, and its exit. */
function runnerApart(t, data, env, own) {
  const home = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-harness-allow-home-"));
  // NODE_TEST_CONTEXT: the stand-in's own guard (a test runner's) holds in the runner's process too, so a runner that
  // took the claim would start the fake OpenCode there.
  const all = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, XDG_CONFIG_HOME: home, TMPDIR: process.env.TMPDIR ?? tmpdir(), AGENTRUN_TELEMETRY: "0", AGENTRUN_ACCOUNTS: "0", AGENTRUN_RUN_USER: "same", NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT, ...env, ...own };
  for (const name of ["AGENTRUN_API_ONLY", "AGENTRUN_PUBLIC_URL", "RENDER_EXTERNAL_URL"]) assert.equal(all[name], undefined, `${name} is not in the runner's environment`);
  const child = spawn(process.execPath, [CLI, "runner", "--data", data, "--name", "apart-1"], { env: all, stdio: ["ignore", "pipe", "pipe"] });
  const said = { out: "", err: "" };
  child.stdout.on("data", (chunk) => void (said.out += chunk));
  child.stderr.on("data", (chunk) => void (said.err += chunk));
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
    rmSync(home, { recursive: true, force: true });
  });
  return { child, said, exited };
}

async function ready({ child, said }) {
  const end = Date.now() + 30_000;
  while (!/^Runner apart-1 ready: /m.test(said.out) && child.exitCode === null && Date.now() < end) await sleep(50);
  assert.match(said.out, /^Runner apart-1 ready: /m, JSON.stringify(said));
}

// A runner in a process of its own: a plain one, one in the hosted image's environment, and one its supervisor started in
// the runner role. Each reads the server's SQLite store here, as no Postgres is here: the rule never reads the store.
for (const [shape, own] of [
  ["(agentrun-serve runner)", {}],
  ["in the hosted image's environment", { NODE_ENV: "production", AGENTRUN_IN_IMAGE: "1" }],
  ["started in the runner role, one run at a time", { AGENTRUN_SUPERVISOR_ROLE: "runner", AGENTRUN_MAX_RUNS: "1" }],
]) test(`a runner in a process of its own ${shape}, the list unset, refuses the claim of an opencode run before OpenCode starts`, { timeout: 120_000 }, async (t) => {
  const queued = await queuedOpenCodeRun(t);
  const apart = runnerApart(t, queued.server.data, queued.env, own);
  await ready(apart);
  await refusedAtClaim(queued);
  apart.child.kill("SIGTERM");
  assert.equal((await apart.exited).code, 0, `the runner stops cleanly: ${apart.said.err}`);
});

// Its control: the same runner whose own list names opencode starts OpenCode, so its refusal above is what keeps it off.
test("a runner in a process of its own whose list names opencode runs the claim: the fake OpenCode starts", { timeout: 120_000 }, async (t) => {
  const queued = await queuedOpenCodeRun(t);
  const apart = runnerApart(t, queued.server.data, queued.env, { [LIST]: "pi,opencode" });
  await ready(apart);
  const { last } = await follow(queued.server.api, queued.runId, ["completed", "failed", "cancelled"], { deadlineMs: 60_000 });
  assert.equal(last.status, "completed", JSON.stringify((await queued.server.api("GET", `/runs/${queued.runId}`)).body));
  assert.ok(existsSync(queued.marker), "the fake OpenCode was started");
  apart.child.kill("SIGTERM");
  await apart.exited;
});

test("a runner in a process of its own whose list is set to blanks alone does not start, naming the setting", { timeout: 60_000 }, async (t) => {
  const queued = await queuedOpenCodeRun(t);
  const apart = runnerApart(t, queued.server.data, queued.env, { [LIST]: " , " });
  const { code } = await apart.exited;
  assert.notEqual(code, 0, JSON.stringify(apart.said));
  assert.match(apart.said.err, new RegExp(`${LIST} is set but names no harness`), JSON.stringify(apart.said));
  assert.equal(existsSync(queued.marker), false);
});

/** What the CLI runner's claim check answers for `harnesses` in a process whose environment is `env` alone, the store's
 *  URL held as the launcher hands it over (secrets.ts): runner/main.ts runnerFacts, read by harness-loops.ts
 *  refuseHarnessOff, as each claim reads them. */
function claimCheck(env, harnesses) {
  const probe = `
await import(${JSON.stringify(SECRETS)});
const { runnerFacts } = await import(${JSON.stringify(RUNNER_MAIN)});
const { refuseHarnessOff } = await import(${JSON.stringify(HARNESS_LOOPS)});
const out = {};
for (const harness of ${JSON.stringify(harnesses)}) out[harness] = await refuseHarnessOff({ env: process.env, serverFacts: () => runnerFacts(process.env) }, harness).then(() => null, (e) => ({ name: e.name, message: e.message }));
console.log(JSON.stringify(out));
`;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", probe], { env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR ?? tmpdir(), AGENTRUN_TELEMETRY: "0", ...env }, encoding: "utf8" });
  return JSON.parse(out.trim().split("\n").at(-1));
}

test("a hosted runner's shape (a held store URL, the runner role, no API-only, no public URL), the list unset: its claim check refuses opencode, goose, cursor and antigravity, harness_not_allowed, and takes pi; it quotes no store URL", () => {
  const answered = claimCheck(RUNNER_SHAPE, [...OFF, "pi"]);
  for (const harness of OFF) {
    assert.equal(answered[harness]?.name, "ClaimRefused", JSON.stringify(answered));
    assert.equal(answered[harness].message, `harness_not_allowed: ${runnerRefused(harness)}`);
  }
  assert.equal(answered.pi, null, JSON.stringify(answered));
  assert.doesNotMatch(JSON.stringify(answered), /db\.invalid/);
  const listed = claimCheck({ ...RUNNER_SHAPE, [LIST]: HOSTED }, ["opencode", "codex"]);
  assert.deepEqual(listed, { opencode: { name: "ClaimRefused", message: `harness_not_allowed: ${runnerRefused("opencode")}` }, codex: null });
});
