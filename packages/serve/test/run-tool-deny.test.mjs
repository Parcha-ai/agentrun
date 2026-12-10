// A run's own denies (RunCreate `tool_settings`, run-tool-settings.ts): `{"<settings key>": {"permission": "deny"}}` at a
// run's start, read by that run alone as if its definition denied each key (default-tools.ts runRevision). The browser on
// by default is left out, the run's record saying why; a tool the definition names is refused by the run's gate; a
// named tool that could not run here is no 409, as under a definition's deny. Only a deny is taken (422 otherwise), the
// stored definition is never changed and no revision is made, and the launch keeps the denies for every claim of the run.
// No key, no network: the browser is the faux one.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { stores } from "./runner-support.mjs";
import { agent, builtConsole, call, cookieOf, follow, serve, whenFree, withEnv } from "./support.mjs";

const { defaultTools, runRevision } = await import("../dist/default-tools.js");
const { launchBody, readLaunchBody } = await import("../dist/run-launch.js");
const { readRunToolSettings, runToolSettingsIssues, runToolSettingsOf, withRunToolSettings } = await import("../dist/run-tool-settings.js");
const { adapterRunGate } = await import("../dist/runner/adapter-run-spec.js");
const { deniedText } = await import("../dist/refusal-words.js");
const presence = await import("../dist/runner/presence.js");
const { RUNNER_STALE_MS } = await import("../dist/store/store.js");

const FAUX_BROWSER = new URL("./fixtures/faux-browser.mjs", import.meta.url).pathname;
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
  await follow(api, started.body.run_id, ["completed", "failed"]);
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
