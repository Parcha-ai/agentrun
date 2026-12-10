// A run's own denies (RunCreate `tool_settings`, run-tool-settings.ts): `{"<settings key>": {"permission": "deny"}}` at a
// run's start, read by that run alone as if its definition denied each key (default-tools.ts runRevision). The browser on
// by default is left out, the run's record saying why; a tool the definition names is refused by the run's gate; a
// named tool that could not run here is no 409, as under a definition's deny. Only a deny is taken (422 otherwise), the
// stored definition is never changed and no revision is made, and the launch keeps the denies for every claim of the run.
// No key, no network: the browser is the faux one.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { stores } from "./runner-support.mjs";
import { agent, builtConsole, call, cookieOf, follow, scratch, serve, whenFree, withEnv } from "./support.mjs";

const { defaultTools, runRevision } = await import("../dist/default-tools.js");
const { launchBody, readLaunchBody } = await import("../dist/run-launch.js");
const { readRunToolSettings, runDeniedWords, runToolSettingsIssues, runToolSettingsOf, withRunToolSettings } = await import("../dist/run-tool-settings.js");
const { adapterRunGate } = await import("../dist/runner/adapter-run-spec.js");
const { deniedText } = await import("../dist/refusal-words.js");
const { permissionOf } = await import("../dist/tool-gate.js");
const presence = await import("../dist/runner/presence.js");
const { RUNNER_STALE_MS } = await import("../dist/store/store.js");
const { prepareLaunch } = await import("../dist/runs-over-store.js");
const { resolveRunnerLoop } = await import("../dist/runner/harness-loops.js");

const FAUX_BROWSER = new URL("./fixtures/faux-browser.mjs", import.meta.url).pathname;
const FAKE_DOCKER = new URL("./fixtures/fake-docker.mjs", import.meta.url).pathname;
/** Test keys, no real ones. */
const BB = { BROWSERBASE_API_KEY: "fake-test-key", BROWSERBASE_PROJECT_ID: "fake-project" };
const KEYS = ["BROWSERBASE_API_KEY", "BROWSERBASE_PROJECT_ID", "KERNEL_API_KEY", "AGENTRUN_SEAL_KEY", "FAUX_BROWSER_LOG"];
const RUNNER = { mode: "runner" };
const JSON_HEADERS = { "content-type": "application/json" };
const OWNER_PASSWORD = ["not-a-secret", "owner"].join("-");
const PLAIN = { kind: "agentic", body: { instructions: "Answer.", tools: ["bash", "read"] } };
const DENY_BROWSER = { browser: { permission: "deny" } };
const RUN_DENIED = "browser is on by default, and this run has none: its start denied it (tool_settings.browser)";
/** The first release whose runners read a run's own denies (runner/presence.ts RUN_TOOL_DENIES_FLOOR). */
const FLOOR = presence.RUN_TOOL_DENIES_FLOOR;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The runner beside a test's server says, on its row, a release at RUN_TOOL_DENIES_FLOOR: a build from main says main's
 *  package.json version, a release below the floor, and a start that denies anything is refused (503) while it is there.
 *  Its renewals touch only when it was seen, so its row keeps the version put here. */
async function runnerAtFloor(store) {
  for (let i = 0; ; i++) {
    const [row] = await store.runners.live(RUNNER_STALE_MS);
    if (row) {
      await store.runners.put({ ...row, version: FLOOR });
      assert.ok((await store.runners.live(RUNNER_STALE_MS)).every((one) => one.version === FLOOR), "the runner says the floor");
      return;
    }
    assert.ok(i < 600, "the runner beside the server says it is there");
    await sleep(50);
  }
}

test("the start's decision: a run that denies the browser is given none, and its record says why; one that does not keeps the default", () => {
  assert.deepEqual(defaultTools(BB, PLAIN, RUNNER, {}, { runSettings: DENY_BROWSER }), { granted: [], leftOut: [{ tool: "browser", why: RUN_DENIED }] });
  assert.deepEqual(defaultTools(BB, PLAIN, RUNNER, {}), { granted: ["browser"], leftOut: [] }, "without it the default stands");
  assert.deepEqual(defaultTools(BB, PLAIN, RUNNER, {}, { runSettings: { web_fetch: { permission: "deny" } } }), { granted: ["browser"], leftOut: [] }, "a deny of another tool leaves the browser be");
  // Its record says the run's words even with no browser key: the start's deny is why, before any key.
  assert.deepEqual(defaultTools({}, PLAIN, RUNNER, {}, { runSettings: DENY_BROWSER }).leftOut, [{ tool: "browser", why: RUN_DENIED }]);
  // A workflow never had it, and an agent that names it has its explicit grant, which its gate refuses instead.
  assert.deepEqual(defaultTools(BB, { kind: "workflow", body: { workflow: {}, tools: [] } }, RUNNER, {}, { runSettings: DENY_BROWSER }), { granted: [], leftOut: [] });
  assert.deepEqual(defaultTools(BB, { ...PLAIN, body: { ...PLAIN.body, tools: ["read", "browser"] } }, RUNNER, {}, { runSettings: DENY_BROWSER }), { granted: [], leftOut: [] });
});

test("the revision as the run runs it: the run's denies over its definition's tool settings, the rest of each key kept, the stored revision untouched", () => {
  const row = { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", tools: ["read", "bash"], toolSettings: { bash: { permission: "allow", policy: "read-only" }, read: { permission: "allow" } } } };
  assert.equal(runRevision(row, {}), row, "no denies, no defaults: the same revision");
  assert.equal(runRevision(row, { toolSettings: {} }), row);
  const once = runRevision(row, { toolSettings: { bash: { permission: "deny" }, browser: { permission: "deny" } } });
  assert.deepEqual(once.body.toolSettings, { bash: { permission: "deny", policy: "read-only" }, read: { permission: "allow" }, browser: { permission: "deny" } });
  assert.deepEqual(runRevision(once, { toolSettings: { bash: { permission: "deny" }, browser: { permission: "deny" } } }).body, once.body, "applied twice, the same");
  assert.deepEqual(row.body.toolSettings, { bash: { permission: "allow", policy: "read-only" }, read: { permission: "allow" } }, "the stored revision is not changed");
  assert.deepEqual(runRevision({ body: { tools: ["read"] } }, { defaultTools: ["browser"], toolSettings: { read: { permission: "deny" } } }).body, { tools: ["read", "browser"], toolSettings: { read: { permission: "deny" } } }, "defaults and denies both");
  assert.equal(withRunToolSettings(undefined, undefined), undefined);
});

test("the launch keeps the run's denies and reads them back; ones that can't be read make the launch unreadable", () => {
  const launch = { input: {}, title: "t", place: RUNNER, toolSettings: { browser: { permission: "deny" } }, toolsLeftOut: [{ tool: "browser", why: RUN_DENIED }] };
  const body = JSON.parse(JSON.stringify(launchBody(launch)));
  assert.deepEqual(body.tool_settings, { browser: { permission: "deny" } });
  const read = readLaunchBody(body);
  assert.deepEqual(read.toolSettings, { browser: { permission: "deny" } });
  assert.deepEqual(read.toolsLeftOut, [{ tool: "browser", why: RUN_DENIED }]);
  assert.equal(readLaunchBody(JSON.parse(JSON.stringify(launchBody({ input: {}, title: "t", place: RUNNER })))).toolSettings, undefined, "none kept, none read");
  for (const bad of [[], "browser", { browser: { permission: "allow" } }, { browser: { permission: "deny", pin: {} } }, { "Not A Key": { permission: "deny" } }]) {
    assert.equal(readRunToolSettings(bad), null, JSON.stringify(bad));
    assert.equal(readLaunchBody({ ...body, tool_settings: bad }), undefined, `a launch with ${JSON.stringify(bad)} does not read`);
  }
});

test("only a deny is taken, key by key, in tool_settings.<key>[.<field>]", () => {
  const issues = (value) => runToolSettingsIssues(value).map((issue) => [issue.field, issue.reason]);
  assert.deepEqual(issues(undefined), []);
  assert.deepEqual(issues({}), []);
  assert.deepEqual(issues(DENY_BROWSER), []);
  assert.deepEqual(issues({ "mcp:fake/*": { permission: "deny" }, "mcp:fake/note": { permission: "deny" }, web_fetch: { permission: "deny" } }), []);
  assert.deepEqual(issues([]), [["tool_settings", "wrong_type"]]);
  assert.deepEqual(issues("browser"), [["tool_settings", "wrong_type"]]);
  assert.deepEqual(issues({ browser: { permission: "allow" } }), [["tool_settings.browser.permission", "not_an_option"]]);
  assert.deepEqual(issues({ browser: { permission: "ask" } }), [["tool_settings.browser.permission", "not_an_option"]]);
  assert.deepEqual(issues({ browser: {} }), [["tool_settings.browser.permission", "missing"]]);
  assert.deepEqual(issues({ browser: "deny" }), [["tool_settings.browser", "wrong_type"]]);
  assert.deepEqual(issues({ browser: { permission: "deny", provider: "kernel" } }), [["tool_settings.browser.provider", "not_allowed"]]);
  assert.deepEqual(issues({ "Not A Key": { permission: "deny" } }), [["tool_settings.Not A Key", "bad_format"]]);
  assert.deepEqual(issues(Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`mcp:s${i}/*`, { permission: "deny" }]))), [["tool_settings", "too_many"]]);
  assert.deepEqual(runToolSettingsOf({ web_fetch: { permission: "deny" }, browser: { permission: "deny" } }), { browser: { permission: "deny" }, web_fetch: { permission: "deny" } });
  assert.equal(runToolSettingsOf({}), undefined);
});

test("the gate: a tool its definition names and allows is refused under the run's deny, in a deny's words; without the deny it runs", async (t) => {
  const opened = await stores({ runners: 1 });
  await opened.server.settings.put("tool-settings", { web_fetch: { permission: "allow" }, web_search: { permission: "allow" } });
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "run-tool-deny-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stored = { kind: "agentic", body: { instructions: "Answer.", tools: ["web_fetch", "web_search"], toolSettings: { web_fetch: { permission: "allow" } }, approvals: "ask" } };
  // The launch as a claim reads it back, then the revision as every claim reader takes it (runRevision).
  const launch = readLaunchBody(JSON.parse(JSON.stringify(launchBody({ input: {}, title: "t", place: RUNNER, toolSettings: { web_fetch: { permission: "deny" } } }))));
  const ran = async () => ({ ran: new Set(), unnamed: 0, ended: new Set(), args: new Map() });
  const fetchCall = { callId: "c1", tool: "web_fetch", args: { url: "https://example.com/" } };
  const denied = await adapterRunGate(opened.runners[0], { runId: "run-1" }, runRevision(stored, launch), root, undefined, { facts: undefined });
  assert.deepEqual(await denied(fetchCall, { ran }), { deny: deniedText("web_fetch", undefined, "agent") });
  assert.equal(await denied({ callId: "c2", tool: "web_search", args: { query: "x" } }, { ran }), "allow", "a tool the run does not deny runs");
  const open = await adapterRunGate(opened.runners[0], { runId: "run-2" }, runRevision(stored, readLaunchBody(JSON.parse(JSON.stringify(launchBody({ input: {}, title: "t", place: RUNNER }))))), root, undefined, { facts: undefined });
  assert.equal(await open(fetchCall, { ran }), "allow", "without the run's deny the definition's allow stands");
});

test("through the API: a run that denies the browser starts without it, its record and its browser route say why; the default stands for the next; the agent is not changed", { timeout: 120_000 }, async (t) => {
  withEnv(t, { ...BB, AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") }, KEYS);
  // A run's browser route takes the owner's password sign-in: a server with accounts, its owner set up.
  const { api, store, port } = await serve(t, { accounts: true, openSetup: true, console: await builtConsole(t), fauxBrowser: FAUX_BROWSER });
  const made = await call(port, { method: "POST", path: "/v2/setup", headers: { ...JSON_HEADERS, origin: `http://127.0.0.1:${port}` }, body: { password: OWNER_PASSWORD } });
  assert.equal(made.status, 201, made.text);
  await runnerAtFloor(store);
  assert.equal((await api("GET", "/capabilities")).body.features?.run_tool_denies, true, "capabilities say the server takes it");
  assert.equal((await whenFree(() => api("POST", "/agents", agent("plain", { instructions: "Answer.", tools: ["read"] })))).status, 201);
  const before = (await api("GET", "/agents/plain")).body;
  const revisions = (await api("GET", "/agents/plain/revisions")).body.revisions.length;

  const started = await api("POST", "/agents/plain/runs", { input: { content: "Say hello." }, tool_settings: DENY_BROWSER });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  await follow(api, started.body.run_id, ["completed", "failed"]);
  const { body } = await store.runs.launch(started.body.run_id);
  assert.deepEqual(body.tool_settings, DENY_BROWSER, "its launch keeps the deny, for every claim of it");
  assert.equal(body.default_tools, undefined, "no default browser");
  assert.equal(body.plane?.browser, undefined, "none in its plane");
  assert.deepEqual(body.tools_left_out, [{ tool: "browser", why: RUN_DENIED }]);
  const browser = await call(port, { path: `/v2/runs/${started.body.run_id}/browser`, headers: { cookie: cookieOf(made) } });
  assert.equal(browser.status, 200, browser.text);
  assert.deepEqual(browser.json, { state: "off", reason: RUN_DENIED }, "the run's browser says why it has none");

  // The next run, with no deny, gets the default as before.
  const next = await api("POST", "/agents/plain/runs", { input: { content: "Say hello." } });
  assert.equal(next.status, 202, JSON.stringify(next.body));
  await follow(api, next.body.run_id, ["completed", "failed"]);
  const nextLaunch = (await store.runs.launch(next.body.run_id)).body;
  assert.deepEqual(nextLaunch.default_tools, ["browser"]);
  assert.equal(nextLaunch.tool_settings, undefined);

  // Nothing was written into the agent: the same definition and current revision, no revision made.
  const after = (await api("GET", "/agents/plain")).body;
  assert.deepEqual(after.definition, before.definition);
  assert.equal(after.current_revision, before.current_revision);
  assert.equal((await api("GET", "/agents/plain/revisions")).body.revisions.length, revisions);

  // An inline run (POST /runs) takes it the same way.
  const inline = await api("POST", "/runs", { external: { source: "host", kind: "agent", id: "plain-inline", version: 1 }, definition: { name: "Plain inline", instructions: "Answer.", tools: ["read"] }, input: { content: "Say hello." }, tool_settings: DENY_BROWSER });
  assert.equal(inline.status, 202, JSON.stringify(inline.body));
  await follow(api, inline.body.run_id, ["completed", "failed"]);
  const inlineLaunch = (await store.runs.launch(inline.body.run_id)).body;
  assert.deepEqual([inlineLaunch.tool_settings, inlineLaunch.default_tools, inlineLaunch.tools_left_out], [DENY_BROWSER, undefined, [{ tool: "browser", why: RUN_DENIED }]]);

  // The run read serves its denies, as its tool quotas are served; a run with none has no field.
  assert.deepEqual((await api("GET", `/runs/${started.body.run_id}`)).body.tool_settings, DENY_BROWSER, "the run read serves its denies");
  assert.equal(Object.hasOwn((await api("GET", `/runs/${next.body.run_id}`)).body, "tool_settings"), false, "none for a run with none");

  // An agent that names the browser, on this server where it has a key: the run that denies it has no browser either, and
  // its browser route says so in the deny's words, never a vendor.
  assert.equal((await api("POST", "/agents", agent("named-browser", { instructions: "Answer.", tools: ["read", "browser"] }))).status, 201);
  const named = await api("POST", "/agents/named-browser/runs", { input: { content: "Say hello." }, tool_settings: DENY_BROWSER });
  assert.equal(named.status, 202, JSON.stringify(named.body));
  await follow(api, named.body.run_id, ["completed"]);
  const namedBrowser = await call(port, { path: `/v2/runs/${named.body.run_id}/browser`, headers: { cookie: cookieOf(made) } });
  assert.equal(namedBrowser.status, 200, namedBrowser.text);
  assert.deepEqual(namedBrowser.json, { state: "off", reason: runDeniedWords("browser") }, "a named browser the run denied is off, in the deny's words");
  const plainNamed = await api("POST", "/agents/named-browser/runs", { input: { content: "Say hello." } });
  assert.equal(plainNamed.status, 202, JSON.stringify(plainNamed.body));
  await follow(api, plainNamed.body.run_id, ["completed"]);
  const plainBrowser = await call(port, { path: `/v2/runs/${plainNamed.body.run_id}/browser`, headers: { cookie: cookieOf(made) } });
  assert.notEqual(plainBrowser.json?.state, "off", `without the deny the named browser is the run's: ${plainBrowser.text}`);
});

test("through the API: an agent that names the browser on a server with no browser key is refused (409), and starts under the run's deny, as under its definition's", { timeout: 90_000 }, async (t) => {
  withEnv(t, {}, KEYS);
  const { api, store } = await serve(t);
  await runnerAtFloor(store);
  assert.equal((await whenFree(() => api("POST", "/agents", agent("named", { instructions: "Answer.", tools: ["read", "browser"] })))).status, 201);
  const refused = await api("POST", "/agents/named/runs", { input: { content: "Say hello." } });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  const started = await api("POST", "/agents/named/runs", { input: { content: "Say hello." }, tool_settings: DENY_BROWSER });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  // It runs to its end: no browser or key refusal fails it.
  const ended = await follow(api, started.body.run_id, ["completed", "failed"]);
  const read = (await api("GET", `/runs/${started.body.run_id}`)).body;
  assert.equal(ended.last.status, "completed", JSON.stringify(read.error ?? read));
  const { body } = await store.runs.launch(started.body.run_id);
  assert.deepEqual(body.tool_settings, DENY_BROWSER);
  assert.equal(body.tools_left_out, undefined, "a named tool is no default: its gate refuses it instead");
});

test("validation through the API: another permission, another field, another shape or no settings key is 422 input_invalid naming tool_settings.<key>; the document says the field", { timeout: 60_000 }, async (t) => {
  const { api } = await serve(t);
  assert.equal((await whenFree(() => api("POST", "/agents", agent("checked", { instructions: "Answer.", tools: ["read"] })))).status, 201);
  const refused = async (toolSettings) => {
    const sent = await api("POST", "/agents/checked/runs", { input: { content: "hi" }, tool_settings: toolSettings });
    assert.equal(sent.status, 422, JSON.stringify([toolSettings, sent.body]));
    assert.equal(sent.body.error.code, "input_invalid");
    return sent.body.error.fields.map((field) => [field.field, field.reason]);
  };
  assert.deepEqual(await refused({ browser: { permission: "allow" } }), [["tool_settings.browser.permission", "not_an_option"]]);
  assert.deepEqual(await refused({ browser: { permission: "deny", pin: { url: "x" } } }), [["tool_settings.browser.pin", "not_allowed"]]);
  assert.deepEqual(await refused(["browser"]), [["tool_settings", "wrong_type"]]);
  assert.deepEqual(await refused({ browser: true }), [["tool_settings.browser", "wrong_type"]]);
  assert.deepEqual(await refused({ "no such tool": { permission: "deny" } }), [["tool_settings.no such tool", "bad_format"]]);
  const doc = (await api("GET", "/openapi.json")).body;
  const create = doc.components.schemas.RunCreate.properties.tool_settings;
  assert.equal(create?.["x-agentrun-serve"], "runtooldenies/1");
  assert.deepEqual(create.additionalProperties.properties.permission.enum, ["deny"]);
  assert.ok(doc.components.schemas.RunCreateInline.properties.tool_settings, "POST /runs takes it too");
  assert.equal(doc.components.schemas.Features?.properties?.run_tool_denies?.["x-agentrun-serve"], "runtooldenies/1");
});

// Review: the run is blamed only where its deny decides. A default its definition or this server denies is turned off as
// before, with no record; the run's words are only for one nothing else denied.
test("the start's decision blames the run only where its deny is the deciding one: a default its definition or the server denies is left out silently, as before", () => {
  const ownDeny = { ...PLAIN, body: { ...PLAIN.body, toolSettings: { browser: { permission: "deny" } } } };
  assert.deepEqual(defaultTools(BB, ownDeny, RUNNER, {}, { runSettings: DENY_BROWSER }), { granted: [], leftOut: [] }, "the definition's deny decides");
  assert.deepEqual(defaultTools(BB, ownDeny, RUNNER, {}), { granted: [], leftOut: [] }, "as without the run's");
  assert.deepEqual(defaultTools(BB, PLAIN, RUNNER, { browser: { permission: "deny" } }, { runSettings: DENY_BROWSER }), { granted: [], leftOut: [] }, "the server's deny decides");
  assert.deepEqual(defaultTools(BB, PLAIN, RUNNER, {}, { runSettings: DENY_BROWSER }), { granted: [], leftOut: [{ tool: "browser", why: RUN_DENIED }] }, "the run's alone: its words");
});

// Review: within one layer the gate reads a tool's own key before its server's wildcard, so a definition's exact allow
// would stand past a run's wildcard deny merged into the same layer. A run's deny always wins.
test("a run's wildcard deny wins over its definition's exact allow under it; another server's keys and the definition's other fields are kept", () => {
  const stored = { kind: "agentic", body: { instructions: "Answer.", tools: ["mcp:fake/note", "mcp:fake/add", "mcp:other/note"], toolSettings: { "mcp:fake/note": { permission: "allow", pin: { to: "a@example.com" } }, "mcp:fake/add": { permission: "bogus" }, "mcp:other/note": { permission: "allow" }, "monid:acme/lookup": { permission: "allow" } } } };
  const asRun = runRevision(stored, { toolSettings: { "mcp:fake/*": { permission: "deny" }, "monid:acme/*": { permission: "deny" } } });
  const own = asRun.body.toolSettings;
  assert.equal(permissionOf("mcp:fake/note", {}, stored.body.toolSettings), "allow", "the definition alone allows it");
  assert.equal(permissionOf("mcp:fake/note", {}, own), "deny", "the run's wildcard deny wins over the definition's exact allow");
  assert.equal(permissionOf("mcp:fake/add", {}, own), "deny", "and over a value that is no permission (read as ask)");
  assert.equal(permissionOf("mcp:fake/other", {}, own), "deny", "a tool the definition sets nothing for");
  assert.equal(permissionOf("monid:acme/lookup", {}, own), "deny", "a monid provider's wildcard too");
  assert.equal(permissionOf("mcp:other/note", {}, own), "allow", "another server's tool is not the run's to deny");
  assert.deepEqual(own["mcp:fake/note"], { permission: "deny", pin: { to: "a@example.com" } }, "its pin kept");
  assert.deepEqual(runRevision(asRun, { toolSettings: { "mcp:fake/*": { permission: "deny" }, "monid:acme/*": { permission: "deny" } } }).body, asRun.body, "applied twice, the same");
  assert.deepEqual(stored.body.toolSettings["mcp:fake/note"], { permission: "allow", pin: { to: "a@example.com" } }, "the stored revision is not changed");
});

// Review asked whether a shell tool other than bash validates and denies nothing: none of them is a settings key (each is
// held to bash's), so each is 422 already.
test("a shell tool other than bash is no settings key, and is refused in a run's tool settings; bash itself is taken", () => {
  for (const key of ["bash_background", "bash_output", "bash_input", "bash_signal", "bash_list"]) assert.deepEqual(runToolSettingsIssues({ [key]: { permission: "deny" } }).map((issue) => [issue.field, issue.reason]), [[`tool_settings.${key}`, "bad_format"]], key);
  assert.deepEqual(runToolSettingsIssues({ bash: { permission: "deny" } }), []);
});

// Review: a runner of a build before this field reads the launch without tool_settings and runs the tools it denies. The
// pattern of a message's expect_mode (runner/presence.ts): a floor release, a start refused while an earlier runner is
// there, and capabilities true only while every live runner knows it.
test("a runner's build knows a run's own denies from RUN_TOOL_DENIES_FLOOR, by a message's expect_mode rule", async () => {
  const { knowsRunToolDenies, refuseRunToolDeniesWhileEarlierRunner, runToolDeniesKnown } = presence;
  const before = FLOOR.replace(/\d+$/, (n) => String(Number(n) - 1));
  assert.equal(knowsRunToolDenies(FLOOR, "0.1.0-beta.1"), true, "the floor");
  assert.equal(knowsRunToolDenies(before, "0.1.0-beta.1"), false, `${before}, before it`);
  assert.equal(knowsRunToolDenies(null, "0.1.0-beta.1"), false, "no version");
  assert.equal(knowsRunToolDenies("0.1.0-canary.7.gabc1234", "0.1.0-canary.7.gabc1234"), true, "a canary of the server's own build");
  assert.equal(knowsRunToolDenies("0.1.0-canary.8.gdef5678", "0.1.0-canary.7.gabc1234"), false, "a canary of another build");
  const runners = (...versions) => ({ live: async () => versions.map((version, i) => ({ runner: `runner-${i}`, version })) });
  assert.equal(await runToolDeniesKnown(runners(), "0.1.0-beta.1"), true, "no runner there");
  assert.equal(await runToolDeniesKnown(runners(FLOOR, before), "0.1.0-beta.1"), false, "one earlier runner");
  await refuseRunToolDeniesWhileEarlierRunner(runners(FLOOR), "0.1.0-beta.1");
  await assert.rejects(refuseRunToolDeniesWhileEarlierRunner(runners(FLOOR, before), "0.1.0-beta.1"), (error) => error.code === "unavailable" && /runner-1/.test(error.message) && /tool_settings/.test(error.message) && error.message.includes(FLOOR));
});

test("through the API: while a runner of an earlier build is there, a start that denies anything is 503 unavailable and nothing is written, capabilities say false; once every runner knows it, it is taken", { timeout: 60_000 }, async (t) => {
  const { api, store } = await serve(t, { runner: false });
  assert.equal((await whenFree(() => api("POST", "/agents", agent("rolled", { instructions: "Answer.", tools: ["read"] })))).status, 201);
  const runner = { runner: "runner-old", incarnation: "i-old", refused: null, slots: 4 };
  await store.runners.put({ ...runner, version: "0.1.0-beta.560" });
  assert.equal((await api("GET", "/capabilities")).body.features.run_tool_denies, false, "an earlier runner is there");
  const refused = await api("POST", "/agents/rolled/runs", { input: { content: "hi" }, tool_settings: DENY_BROWSER });
  assert.equal(refused.status, 503, JSON.stringify(refused.body));
  assert.equal(refused.body.error.code, "unavailable");
  assert.match(refused.body.error.message, /runner-old at 0\.1\.0-beta\.560/);
  assert.deepEqual((await api("GET", "/agents/rolled/runs")).body.runs, [], "nothing was written");
  // A start with none, or `{}`, is no deny: taken as ever.
  assert.equal((await api("POST", "/agents/rolled/runs", { input: { content: "hi" }, tool_settings: {} })).status, 202);
  // The runner rolled to the floor.
  await store.runners.put({ ...runner, version: FLOOR });
  assert.equal((await api("GET", "/capabilities")).body.features.run_tool_denies, true, "every runner knows it");
  const taken = await api("POST", "/agents/rolled/runs", { input: { content: "hi" }, tool_settings: DENY_BROWSER });
  assert.equal(taken.status, 202, JSON.stringify(taken.body));
});

// Review: a native job refuses only a deny it could not keep: `{}` denies nothing.
test("a native job refuses tool_settings that deny anything (422 not_allowed), and takes {} as none", async () => {
  const native = { runtime: "codex", project: "/srv/native-project", machine_id: "machine-1", selector: { kind: "project" }, connected: true, fingerprint: "f", configuration: [], skills: [], mcp_servers: [], issues: [], capabilities: { launch: true } };
  const revision = { id: "rev-native", kind: "agentic", body: { instructions: "Answer.", native, tools: [] } };
  const entry = { agent: { id: "native", name: "native" }, revision, version: 1 };
  // Past the field checks, the start stops at the first dep these fakes leave out: any refusal but tool_settings' will do.
  const deps = { runBodyIssues: () => [], pinnedOf: async () => ({ revision, version: 1 }), inputIssuesOf: async () => [], explainRun: async (issues) => issues, told: (error) => error, readyFiles: async () => {} };
  const fieldOf = async (body) => {
    try {
      await prepareLaunch(deps, entry, { input: { content: "hi" }, ...body });
      return undefined;
    } catch (error) {
      return /takes no tool_settings/.test(error.message) ? "tool_settings" : error.message;
    }
  };
  assert.equal(await fieldOf({ tool_settings: DENY_BROWSER }), "tool_settings", "a deny is refused");
  assert.notEqual(await fieldOf({ tool_settings: {} }), "tool_settings", "{} denies nothing, and is not refused");
  assert.notEqual(await fieldOf({}), "tool_settings");
});

// Review: as for tool quotas, a launch that holds denies and runs past the gate (an SDK run, a connected CLI's capture, a
// native job) is never run: its denies would deny nothing.
test("a launch with its own denies on a loop past the run's gate (sdk, cli_learning, native) is not run at its claim", async (t) => {
  const { server: store } = await stores({ runners: 0 });
  await store.runs.create({ id: "sdk-run", agentId: "agent-1", revisionId: "rev-1" });
  const deps = { env: {}, data: mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "run-tool-deny-claim-")), journal: () => { throw new Error("not read"); }, store, sealKey: Buffer.alloc(32), routeOf: async () => { throw new Error("not routed"); } };
  t.after(() => rmSync(deps.data, { recursive: true, force: true }));
  const base = { input: {}, title: "t", place: RUNNER, toolSettings: DENY_BROWSER };
  for (const loop of [{ sdk: { runtime: "fixture", instructions: "a" } }, { cli_learning: { runtime: "codex-cli", connection_id: "c", connection_generation: "g", session_id: "s", turn_id: "t", instructions: "a", policy_complete: true } }, { native: { runtime: "codex" } }]) {
    await assert.rejects(resolveRunnerLoop(deps, { keysCounted: true })("pi", { ...base, ...loop }, "sdk-run"), /own tool denies are kept by its gate/, Object.keys(loop)[0]);
  }
});

// Review: a pane start joins the agent's live pane as it is (its PaneLive answer, `existing`). One that asks for denies
// joins only a pane that holds them all; a pane started without them would run the tools this start denies.
test("through the API: a pane start with its own denies joins the live pane only when that pane holds them; else 409 agent_not_runnable, nothing made", { timeout: 120_000 }, async (t) => {
  // A fake docker first on PATH and Docker's box listed (pane-stopping.test.mjs's): a pane's agent has a sandbox computer,
  // and with no runner here none is ever started.
  const dir = await scratch(t);
  await mkdir(join(dir, "bin"));
  await mkdir(join(dir, "state"));
  await writeFile(join(dir, "bin", "docker"), `#!/bin/sh\nexport FAKE_DOCKER_STATE='${join(dir, "state")}'\nexec '${process.execPath}' '${FAKE_DOCKER}' "$@"\n`, { mode: 0o755 });
  withEnv(t, { AGENTRUN_EXPERIMENTAL_CODEX_TUI: "1", PATH: `${join(dir, "bin")}:${process.env.PATH}`, FAKE_DOCKER_STATE: join(dir, "state"), AGENTRUN_BOXES: "docker" }, ["AGENTRUN_EXPERIMENTAL_CODEX_TUI", "AGENTRUN_DOCKER_IMAGE", "AGENTRUN_BOX_ALLOW", "DAYTONA_API_KEY"]);
  const { api, store } = await serve(t, { runner: false });
  for (const id of ["open-pane", "denied-pane"]) assert.equal((await whenFree(() => api("POST", "/agents", agent(id, { instructions: "Answer.", tools: ["read"], computer: { kind: "sandbox", provider: "docker" } })))).status, 201);
  const pane = (agentId, extra = {}) => api("POST", `/agents/${agentId}/runs`, { input: { content: "" }, pane: "codex", ...extra });
  // The live panes: one started without denies, one with denies that cover what the start below asks for.
  const open = await pane("open-pane");
  assert.equal(open.status, 202, JSON.stringify(open.body));
  const denied = await pane("denied-pane", { tool_settings: { browser: { permission: "deny" }, "mcp:fake/*": { permission: "deny" } } });
  assert.equal(denied.status, 202, JSON.stringify(denied.body));
  const asks = { tool_settings: { browser: { permission: "deny" }, "mcp:fake/note": { permission: "deny" } } };

  const refused = await pane("open-pane", asks);
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.error.code, "agent_not_runnable");
  assert.ok(refused.body.error.message.includes(`(run ${open.body.run_id}) was started without the denies this start asks for (tool_settings: browser, mcp:fake/note)`), refused.body.error.message);
  assert.deepEqual((await store.runs.list({ agentId: "open-pane" })).map((row) => row.id), [open.body.run_id], "nothing made");

  // A pane that denies them all (mcp:fake/note under its mcp:fake/* deny) is the one asked for: it is joined.
  const joined = await pane("denied-pane", asks);
  assert.deepEqual([joined.status, joined.body.run_id, joined.body.existing], [200, denied.body.run_id, true], JSON.stringify(joined.body));
  // A start with no denies joins the pane started without them, as before.
  const plain = await pane("open-pane");
  assert.deepEqual([plain.status, plain.body.run_id, plain.body.existing], [200, open.body.run_id, true], JSON.stringify(plain.body));
});
