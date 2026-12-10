// The browser by default: an agentic run whose agent does not name `browser` gets it anyway (default-tools.ts), decided at
// the run's start and kept in its launch, where an explicit grant would run here (its place takes it, the plane resolves a
// vendor on this server's keys, its harness binds it) and its agent does not deny it. One it can't be given starts without
// it, and its record says why (the launch's tools_left_out, GET /runs/{id}/browser's reason): never a 409 for a tool the
// agent did not ask for. An agent that names it keeps the explicit grant's checks. A workflow's model nodes never get it.
// Every reader of the run's tools takes the launch's (runTools): a pi run started through the API browses with it, and the
// CLI spec Codex and Claude Agents run on lists the browser's tools for a run its start gave the browser by default. No network: the browser is the faux one.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { specFor, toolNames } from "./runner-spec-support.mjs";
import { agent, answerFlow, builtConsole, call, cookieOf, follow, linkHarnesses, scratch, serve, withEnv } from "./support.mjs";

const { BY_DEFAULT, defaultTools, runRevision, runTools } = await import("../dist/default-tools.js");
const { launchBody, readLaunchBody } = await import("../dist/run-launch.js");
const { cliRunSpecFromLaunch } = await import("../dist/runner/cli-run-spec.js");
const { TOOLS } = await import("../dist/tools.js");
const { auditWriterOf } = await import("../dist/learn/audit.js");
const { blockersOf } = await import("../dist/runnable.js");

const FAUX_BROWSER = new URL("./fixtures/faux-browser.mjs", import.meta.url).pathname;
/** Test keys, no real ones. */
const BB = { BROWSERBASE_API_KEY: "fake-test-key", BROWSERBASE_PROJECT_ID: "fake-project" };
const KEYS = ["BROWSERBASE_API_KEY", "BROWSERBASE_PROJECT_ID", "KERNEL_API_KEY", "AGENTRUN_SEAL_KEY", "FAUX_BROWSER_LOG"];
const RUNNER = { mode: "runner" };
const JSON_HEADERS = { "content-type": "application/json" };
const OWNER_PASSWORD = ["not-a-secret", "owner"].join("-");
const SANDBOX = { mode: "sandbox", box: "docker" };
/** An agent with a shell and a file reader that says nothing of the browser. */
const PLAIN = { kind: "agentic", body: { instructions: "Answer.", tools: ["bash", "read"] } };
const BROWSER_TOOLS = ["snapshot", "run", "screenshot", "browser_read", "browser_release", "browser_relaunch", "browser_request_handoff", "browser_downloads", "browser_upload"];
const NO_KEY = /^browser is on by default, and this run has none: it needs .*BROWSERBASE_API_KEY.*KERNEL_API_KEY/;

test("the browser is the one tool on by default, and capabilities' catalog says so", () => {
  assert.deepEqual(BY_DEFAULT, ["browser"]);
  assert.equal(TOOLS.browser.byDefault, true);
  assert.equal(TOOLS.browser.nodes, false, "no workflow model node takes it");
});

test("an agent that names no browser gets it by default on the runner, on this server's keys", () => {
  assert.deepEqual(defaultTools(BB, PLAIN, RUNNER, {}), { granted: ["browser"], leftOut: [] });
  // On every harness that binds it: pi, and the CLI harnesses, which take it as host tools.
  for (const harness of ["pi", "codex", "claude-agent"]) assert.deepEqual(defaultTools(BB, { ...PLAIN, body: { ...PLAIN.body, harness } }, RUNNER, {}).granted, ["browser"], harness);
  // Kernel's key alone is a browser too.
  assert.deepEqual(defaultTools({ KERNEL_API_KEY: "fake-test-key" }, PLAIN, RUNNER, {}).granted, ["browser"]);
});

test("denied, it is off: the agent's own setting or the server's, with nothing to say of it", () => {
  const denied = { ...PLAIN, body: { ...PLAIN.body, toolSettings: { browser: { permission: "deny" } } } };
  assert.deepEqual(defaultTools(BB, denied, RUNNER, {}), { granted: [], leftOut: [] });
  assert.deepEqual(defaultTools(BB, PLAIN, RUNNER, { browser: { permission: "deny" } }), { granted: [], leftOut: [] }, "the server's deny");
});

test("with no browser key the run gets none, and why is kept in words", () => {
  const { granted, leftOut } = defaultTools({}, PLAIN, RUNNER, {});
  assert.deepEqual(granted, []);
  assert.equal(leftOut.length, 1);
  assert.equal(leftOut[0].tool, "browser");
  assert.match(leftOut[0].why, NO_KEY);
  // A vendor picked whose key is missing: that vendor's words, never the other vendor.
  const picked = defaultTools(BB, PLAIN, RUNNER, { browser: { provider: "kernel" } });
  assert.deepEqual(picked.granted, []);
  assert.match(picked.leftOut[0].why, /kernel is picked, and it needs .*KERNEL_API_KEY/);
});

test("a workflow never gets it: its model nodes take no browser", () => {
  assert.deepEqual(defaultTools(BB, { kind: "workflow", body: { workflow: answerFlow(), tools: [] } }, RUNNER, {}), { granted: [], leftOut: [] });
});

test("an agent that names it, or whose computer is a browser, has it already: no default, and the explicit grant's checks stand", async () => {
  const named = { ...PLAIN, body: { ...PLAIN.body, tools: ["read", "browser"] } };
  assert.deepEqual(defaultTools({}, named, RUNNER, {}), { granted: [], leftOut: [] }, "its own grant, not the default");
  assert.deepEqual(defaultTools(BB, { ...PLAIN, body: { ...PLAIN.body, tools: ["read"], computers: [{ kind: "browser", provider: "browserbase" }] } }, RUNNER, {}), { granted: [], leftOut: [] });
  // Named, with no key: the save warns and a run is refused, as before (runnable.ts), never started without it.
  const blockers = await blockersOf({}, { kind: "agentic", instructions: "Answer.", tools: ["read", "browser"], place: RUNNER }, {}, { offers: [{ id: "pi", available: true }] });
  assert.ok(blockers.some((b) => b.field === "definition.tools[1]" && b.host === true && /The tool browser does not run here on pi: it needs/.test(b.message)), JSON.stringify(blockers));
});

test("a sandbox place takes the browser by default too, by the same rule an explicit grant is held to (tools.ts placeRefusal)", async () => {
  // The runner opens it beside the box and files its work through the run's Workspace, so a sandbox agent gets the default
  // as a runner one does, and denies it the same way (tool_settings.browser.permission "deny").
  const { granted, leftOut } = defaultTools(BB, PLAIN, SANDBOX, {});
  assert.deepEqual(granted, ["browser"]);
  assert.deepEqual(leftOut, []);
  assert.deepEqual(defaultTools(BB, { ...PLAIN, body: { ...PLAIN.body, toolSettings: { browser: { permission: "deny" } } } }, SANDBOX, {}).granted, [], "its agent's deny turns it off");
});

test("a browser beside a sandbox in computers is this default, on the provider it names: granted where that one runs, left out in its words where not", async () => {
  const beside = (provider, extra = {}) => ({ ...PLAIN, body: { ...PLAIN.body, computers: [{ kind: "sandbox", provider: "docker" }, { kind: "browser", provider }], ...extra } });
  assert.deepEqual(defaultTools(BB, beside("auto"), SANDBOX, {}), { granted: ["browser"], leftOut: [] }, "auto: the plane's own order");
  // Named kernel on a server with Browserbase's keys alone: kernel's words, never Browserbase in its place.
  const kernel = defaultTools(BB, beside("kernel"), SANDBOX, {});
  assert.deepEqual(kernel.granted, []);
  assert.match(kernel.leftOut[0].why, /kernel is picked, and it needs .*KERNEL_API_KEY/);
  assert.deepEqual(defaultTools({ ...BB, KERNEL_API_KEY: "fake-test-key" }, beside("kernel"), SANDBOX, {}).granted, ["browser"]);
  // The run's plane resolves the browser on that pick (tools.ts toolingOf), as the claim reads it back.
  const { toolingOf } = await import("../dist/tools.js");
  assert.equal((await toolingOf(beside("kernel"))).overrides?.browser?.provider, "kernel");
  assert.equal((await toolingOf(beside("auto"))).overrides, undefined, "auto picks nothing");
  // A save of it is held to the pick: a vendor whose key is missing warns at the browser, as an explicit pick does.
  const blockers = await blockersOf(BB, { kind: "agentic", instructions: "Answer.", tools: ["read", "browser"], place: SANDBOX, computers: beside("kernel").body.computers }, {}, { offers: [{ id: "pi", available: true }] });
  assert.ok(blockers.some((b) => b.field === "definition.tools[1]" && /kernel is picked, and it needs/.test(b.message)), JSON.stringify(blockers));
});

test("under a dollar cap, a browser whose session time has no price is left out, never given to end the run at its first call", () => {
  // An operator's price that cannot be read is no price, never $0 (browser-cost.ts browserPrice): the cap refuses such a
  // call for good, so a capped run that did not ask for the browser starts without it, and says why.
  const unpriced = { ...BB, AGENTRUN_BROWSER_USD_PER_HOUR_BROWSERBASE: "twelve cents" };
  const capped = defaultTools(unpriced, PLAIN, RUNNER, {}, { capped: true });
  assert.deepEqual(capped.granted, []);
  assert.deepEqual(capped.leftOut, [{ tool: "browser", why: "browser is on by default, and this run has none: browserbase's session time has no price here, and this run has a dollar cap" }]);
  assert.deepEqual(defaultTools(unpriced, PLAIN, RUNNER, {}).granted, ["browser"], "no cap: nothing to refuse it");
  assert.deepEqual(defaultTools(BB, PLAIN, RUNNER, {}, { capped: true }).granted, ["browser"], "the list price counts its time under the cap");
  assert.deepEqual(defaultTools({ ...BB, AGENTRUN_BROWSER_USD_PER_HOUR_BROWSERBASE: "0.2" }, PLAIN, RUNNER, {}, { capped: true }).granted, ["browser"], "an operator's price counts it too");
});

test("a run's tools are its definition's and its start's defaults, each once; its launch keeps both and reads them back", () => {
  assert.deepEqual(runTools(["read"], { defaultTools: ["browser"] }), ["read", "browser"]);
  assert.deepEqual(runTools(undefined, { defaultTools: ["browser"] }), ["browser"]);
  assert.deepEqual(runTools(["read", "browser"], { defaultTools: ["browser"] }), ["read", "browser"]);
  assert.deepEqual(runTools(["read"], undefined), ["read"]);
  assert.deepEqual(runTools(["read"], { defaultTools: ["bash", "browser"] }), ["read", "browser"], "a launch's default is only a tool the catalog marks byDefault");
  const row = { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", tools: ["read"] } };
  assert.equal(runRevision(row, {}), row, "no default: the same revision");
  assert.equal(runRevision(row, { defaultTools: ["bash"] }), row, "a name the catalog does not mark byDefault grants nothing");
  const once = runRevision(row, { defaultTools: ["browser"] });
  assert.deepEqual(once.body.tools, ["read", "browser"]);
  assert.deepEqual(runRevision(once, { defaultTools: ["browser"] }).body.tools, ["read", "browser"], "applied twice, the same");
  assert.deepEqual(row.body.tools, ["read"], "the stored revision is not changed");
  const launch = { input: {}, title: "t", place: RUNNER, defaultTools: ["browser"], toolsLeftOut: [{ tool: "web_search", why: "words" }] };
  const read = readLaunchBody(JSON.parse(JSON.stringify(launchBody(launch))));
  assert.deepEqual([read.defaultTools, read.toolsLeftOut], [["browser"], [{ tool: "web_search", why: "words" }]]);
});

test("a run given the browser by default is never audited: the audit's writer check reads the run's tools, and the browser writes", () => {
  const revision = { body: { instructions: "Answer.", tools: ["read", "web_fetch"] }, mcpPin: null };
  assert.equal(auditWriterOf(revision), undefined, "its definition alone only reads");
  assert.equal(auditWriterOf(revision, {}), undefined, "a run given no default only reads");
  assert.equal(auditWriterOf(revision, { defaultTools: ["browser"] }), "browser", "a run given the browser can act on a live page");
});

// ---- the run's start, through the API -------------------------------------------------------------------------------

test("through the API: an existing agent that names no browser gets it at its next run on a server with a browser key, and browses; one that denies it gets none", { timeout: 90_000 }, async (t) => {
  const log = join(await scratch(t), "browser.jsonl");
  await writeFile(log, "");
  withEnv(t, { ...BB, AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), FAUX_BROWSER_LOG: log }, KEYS);
  const { api, store } = await serve(t, { fauxBrowser: FAUX_BROWSER });
  assert.equal((await api("GET", "/capabilities")).body.tools.find((tool) => tool.name === "browser").by_default, true, "capabilities say it is on by default");
  assert.equal((await api("POST", "/agents", agent("plain", { instructions: "Answer.", tools: ["read"] }))).status, 201);
  assert.equal((await api("POST", "/agents", agent("off", { instructions: "Answer.", tools: ["read"], tool_settings: { browser: { permission: "deny" } } }))).status, 201);
  const run = async (id) => {
    const started = await api("POST", `/agents/${id}/runs`, { input: { content: "Browse the example page." } });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    await follow(api, started.body.run_id, ["completed", "failed"]);
    const { body } = await store.runs.launch(started.body.run_id);
    return { body, view: (await api("GET", `/runs/${started.body.run_id}`)).body };
  };
  const plain = await run("plain");
  assert.deepEqual(plain.body.default_tools, ["browser"], "its launch keeps the default it got");
  assert.equal(plain.body.plane.browser, "browserbase", "its plane resolved the browser on the server's keys");
  assert.match(plain.view.result.final_answer, /The answer is forty-two\. This browser is browserbase's\./, "it browsed");
  const ops = (await readFile(log, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line).op);
  assert.ok(ops.includes("create") && ops.includes("release"), JSON.stringify(ops));
  // The agent's definition is as it was saved: nothing was written back.
  assert.deepEqual((await api("GET", "/agents/plain")).body.definition.tools, ["read"]);
  const off = await run("off");
  assert.equal(off.body.default_tools, undefined, "denied: no default");
  assert.equal(off.body.tools_left_out, undefined, "an opt-out is no drop");
  assert.equal(off.body.plane?.browser, undefined);
  assert.doesNotMatch(off.view.result?.final_answer ?? "", /This browser is/);
});

test("through the API: with no browser key the run starts all the same, without it, and its record says why", { timeout: 90_000 }, async (t) => {
  withEnv(t, {}, KEYS);
  // A run's browser route takes the owner's password sign-in: a server with accounts, its owner set up.
  const { api, store, port } = await serve(t, { accounts: true, openSetup: true, console: await builtConsole(t), fauxBrowser: FAUX_BROWSER });
  const made = await call(port, { method: "POST", path: "/v2/setup", headers: { ...JSON_HEADERS, origin: `http://127.0.0.1:${port}` }, body: { password: OWNER_PASSWORD } });
  assert.equal(made.status, 201, made.text);
  assert.equal((await api("POST", "/agents", agent("plain", { instructions: "Answer.", tools: ["read"] }))).status, 201);
  const started = await api("POST", "/agents/plain/runs", { input: { content: "Say hello." } });
  assert.equal(started.status, 202, `no 409 for a tool the agent never asked for: ${JSON.stringify(started.body)}`);
  await follow(api, started.body.run_id, ["completed"]);
  const { body } = await store.runs.launch(started.body.run_id);
  assert.equal(body.default_tools, undefined);
  assert.equal(body.plane?.browser, undefined, "no browser in its plane");
  assert.deepEqual(body.tools_left_out.map((one) => one.tool), ["browser"]);
  assert.match(body.tools_left_out[0].why, NO_KEY);
  // The served route, GET /runs/{id}/browser, says why in its start's words.
  const browser = await call(port, { path: `/v2/runs/${started.body.run_id}/browser`, headers: { cookie: cookieOf(made) } });
  assert.equal(browser.status, 200, browser.text);
  assert.deepEqual(browser.json, { state: "off", reason: body.tools_left_out[0].why }, "the run's browser says why it has none");
});

// ---- the run spec on each harness -----------------------------------------------------------------------------------

/** The run's one ledger, as the adapter loop hands it: a booking on it is what the browser is bound with (browserListed). */
const LEDGER = { paid: { admit: async () => {}, settle: async () => {} } };
const DEAD = "http://127.0.0.1:9";
const linked = async (_server, _seal, dir) => linkHarnesses(dir);
// pi carries the browser as its own native extension, installed when its session opens, so its spec lists no browser
// tool before then: the run through the API above is pi's (the default harness), offered the browser and browsing with it.
const HARNESSES = {
  codex: { before: linked, build: cliRunSpecFromLaunch, body: { harness: "codex" }, launch: { harness: "codex", model: { provider: "openai", modelId: "gpt-6.1-sol" } }, env: { AGENT_MODEL_BASE_URL: `${DEAD}/v1`, AGENT_MODEL: "gpt-6.1-sol", AGENT_MODEL_API_KEY: "not-a-secret", AGENT_MODEL_PRICE: "1,2,0.5" } },
  "claude-agent": { before: linked, build: cliRunSpecFromLaunch, body: { harness: "claude-agent" }, launch: { harness: "claude-agent", model: { provider: "anthropic", modelId: "claude-opus-5-5" } }, env: { ANTHROPIC_API_KEY: "not-a-secret", ANTHROPIC_BASE_URL: DEAD } },
};

for (const [name, given] of Object.entries(HARNESSES)) {
  test(`${name}: a run its start gave the browser by default lists the browser's tools; one whose start did not lists none`, { timeout: 120_000 }, async (t) => {
    const spec = async (launch) => {
      const { spec: built } = await specFor(t, { ...given, body: { ...given.body, tools: ["bash", "read"] }, launch: { ...given.launch, plane: { browser: "browserbase" }, ...launch }, keys: BB, ledger: LEDGER });
      t.after(() => built.release?.());
      return toolNames(built);
    };
    const on = await spec({ defaultTools: ["browser"] });
    for (const tool of ["snapshot", "run", "screenshot", "browser_read"]) assert.ok(on.some((one) => one === tool || one.endsWith(`__${tool}`)), `${tool} is offered: ${JSON.stringify(on)}`);
    const off = await spec({});
    assert.ok(!off.some((one) => BROWSER_TOOLS.some((tool) => one === tool || one.endsWith(`__${tool}`))), `no browser tool without the default: ${JSON.stringify(off)}`);
  });
}
