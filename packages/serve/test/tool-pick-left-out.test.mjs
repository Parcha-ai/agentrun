// A run never fails to start over a tool its definition picks that cannot run here: it starts with that tool left out,
// its launch's tools_left_out saying why, and the tool is not among the run's tools; the save warns of it, naming the tool
// and why, with or without a default cap. A workflow's model nodes keep such a tool, each call of it answering why it does
// not run here; a call node calling one refuses the run, naming the node, since a call's result is the next node's input.
import assert from "node:assert/strict";
import { test } from "node:test";
import { openStore } from "../dist/store/index.js";
import { agent, answerFlow, flowAgent, follow, serve, withEnv } from "./support.mjs";

const { runRevision } = await import("../dist/default-tools.js");
const { readLaunchBody } = await import("../dist/run-launch.js");
const { launchOf } = await import("../dist/handed-values.js");
const { prepareLaunch } = await import("../dist/runs-over-store.js");
const { TOOL_PLANE_ENV } = await import("../dist/tool-plane.js");
const { bookedWeb } = await import("../dist/runner/pane-loop.js");
const { paneFetch, paneSearch } = await import("../dist/runner/pane-web.js");

/** Every key a picked provider here could be reached by: none is set, so each pick below has no key. */
const KEYS = ["PARALLEL_API_KEY", "FIRECRAWL_API_KEY", "BROWSERBASE_API_KEY", "BROWSERBASE_PROJECT_ID", "KERNEL_API_KEY", "FAL_KEY", "AGENT_MODEL_BASE_URL"];
const PARALLEL_WORDS = "parallel is picked, and it needs a Parallel key: save one in Settings → API Keys (or set PARALLEL_API_KEY where the server starts)";
const FIRECRAWL_WORDS = "firecrawl is picked, and it needs a Firecrawl key: save one in Settings → API Keys (or set FIRECRAWL_API_KEY where the server starts)";

/** The run of `name` started with `extra`, its launch body; the run cancelled. */
async function started(api, store, name, extra = {}) {
  const run = await api("POST", `/agents/${name}/runs`, { input: { content: "Answer soon." }, ...extra });
  assert.equal(run.status, 202, `${name}: a tool it can run without refuses nothing: ${JSON.stringify(run.body)}`);
  const { body } = await store.runs.launch(run.body.run_id);
  await api("POST", `/runs/${run.body.run_id}/cancel`, {});
  return body;
}

test("an agent naming a tool that does not run here (a keyless web pick, a browser with no key or with a vendor picked that has none, a tool whose variables are unset): its save warns and saves, with a default cap too; each run starts without it, saying why", { timeout: 120_000 }, async (t) => {
  withEnv(t, {}, KEYS);
  const { api, store } = await serve(t);
  const cases = [
    { tool: "web_search", settings: { web_search: { provider: "parallel" } }, why: PARALLEL_WORDS },
    { tool: "web_fetch", settings: { web_fetch: { provider: "firecrawl" } }, why: FIRECRAWL_WORDS },
    { tool: "browser", why: /^it needs a Browserbase key: .* or a Kernel key: / },
    { tool: "browser", settings: { browser: { provider: "kernel" } }, why: /^kernel is picked, and it needs a Kernel key/ },
    { tool: "fal", why: /^it needs / },
  ];
  for (const [index, { tool, settings, why }] of cases.entries()) {
    const name = `pick-${index}`;
    const words = (text) => (typeof why === "string" ? assert.equal(text, why, name) : assert.match(text, why, name));
    const definition = { tools: [tool, "read"], ...(settings ? { tool_settings: settings } : {}) };
    for (const cap of [undefined, 0.5]) {
      const id = cap === undefined ? name : `${name}-capped`;
      const saved = await api("POST", "/agents", agent(id, { ...definition, ...(cap !== undefined ? { max_cost_usd: cap } : {}) }));
      assert.equal(saved.status, 201, `${id}: never a 422 for a tool its runs start without: ${JSON.stringify(saved.body)}`);
      const warning = (saved.body.warnings ?? []).find((one) => one.field === "definition.tools[0]");
      assert.ok(warning, `${id}: the save warns of ${tool}: ${JSON.stringify(saved.body.warnings)}`);
      assert.match(warning.message, new RegExp(`^(The tool )?${tool} .*A run starts without it\\.$`), `${id}: the warning names the tool and that a run starts without it`);
      const launch = await started(api, store, id);
      const out = (launch.tools_left_out ?? []).find((one) => one.tool === tool);
      assert.ok(out, `${id}: ${JSON.stringify(launch.tools_left_out)}`);
      const prefix = `${tool} is one of this agent's tools, and this run has none: `;
      assert.ok(out.why.startsWith(prefix), out.why);
      words(out.why.slice(prefix.length));
      assert.ok(warning.message.includes(out.why.slice(prefix.length).replace(/^it /, "")), `${id}: the save's warning says the same why: ${warning.message}`);
      // The named pick is not among the run's tools (its reason is in tools_left_out, above). The rest of the list is not
      // pinned: the default web tools a run gets beside it are default-tools.ts's.
      const tools = runRevision({ body: { tools: definition.tools } }, readLaunchBody(launch)).body.tools;
      assert.ok(!tools.includes(tool), `${id}: not among the run's tools: ${JSON.stringify(tools)}`);
      assert.equal(launch.plane?.[tool], undefined, `${id}: its plane resolves no ${tool}`);
    }
    // An edit that sets a default cap saves too.
    const { version: _, ...current } = (await api("GET", `/agents/${name}`)).body.definition;
    assert.equal((await api("PUT", `/agents/${name}/definition`, { definition: { ...current, max_cost_usd: 0.5 } })).status, 200, `${name}: setting a cap`);
  }
});

test("a workflow: a tool its model nodes alone take that does not run here is left out and the run starts, those nodes' calls of it answering why; one a call node calls refuses the run at its start, naming the node and why, and no run is made", { timeout: 120_000 }, async (t) => {
  withEnv(t, {}, KEYS);
  const { api, store } = await serve(t);
  assert.equal((await api("PUT", "/settings/tools", { web_search: { provider: "parallel" } })).status, 200);
  const flow = answerFlow();
  flow.root.steps[0].tools = ["web_search"];
  const saved = await api("POST", "/agents", flowAgent("model-only", flow));
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  assert.deepEqual(saved.body.warnings.map((one) => one.message), [`The tool web_search does not run here on pi: ${PARALLEL_WORDS}. A run starts, and when node answer calls it, the call answers that it does not run here.`]);
  const run = await api("POST", "/agents/model-only/runs", { input: { question: "What is six times seven?" } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const launch = await launchOf(store, run.body.run_id);
  assert.deepEqual(launch.toolsLeftOut, [{ tool: "web_search", why: `web_search is a tool of this workflow's node answer, and this run has none: ${PARALLEL_WORDS}` }]);
  // Its node keeps the tool, as its run reads its revision: the plane its call reads answers why it does not run here.
  assert.deepEqual(runRevision({ kind: "workflow", body: { tools: ["web_search"] } }, launch).body.tools, ["web_search"], "a workflow's tools are its own");
  assert.match(launch.plane?.web_search ?? "", /^unavailable: /, "the node's web_search answers why");
  const searched = await paneSearch({ [TOOL_PLANE_ENV]: JSON.stringify(launch.plane) }, { objective: "x", queries: ["x"] }, new AbortController().signal);
  assert.equal(searched.ok, false);
  await follow(api, run.body.run_id, ["completed", "failed"]);

  // A call node calling it: its result would be the next node's input, so the run is refused before it is made.
  const calling = answerFlow();
  calling.schemas.Found = { type: "object" };
  calling.root.steps.unshift({ node: "call", label: "look", via: "tool", tool: "web_search", args: { query: "{question}" }, out: "Found", as: "found", deadline_s: 30 });
  const callSaved = await api("POST", "/agents", flowAgent("caller", calling));
  assert.equal(callSaved.status, 201, `a setting of this host fixes it: a warning at save: ${JSON.stringify(callSaved.body)}`);
  const words = `This workflow's call node look calls web_search, which does not run here on pi: ${PARALLEL_WORDS}. A call's result is the next node's input, so the run does not start.`;
  assert.deepEqual(callSaved.body.warnings.map((one) => one.message), [words]);
  const before = (await api("GET", "/runs")).body.runs.length;
  const refused = await api("POST", "/agents/caller/runs", { input: { question: "What is six times seven?" } });
  assert.deepEqual([refused.status, refused.body.error?.code], [409, "agent_not_runnable"], JSON.stringify(refused.body));
  assert.equal(refused.body.error.message, words, "it names the node and why");
  assert.equal((await api("GET", "/runs")).body.runs.length, before, "no run is made, so nothing is held or booked for it");
  // A node of each kind: the call node's refusal wins.
  calling.root.steps[1].tools = ["web_search"];
  assert.equal((await api("POST", "/agents", flowAgent("both", calling))).status, 201);
  assert.equal((await api("POST", "/agents/both/runs", { input: { question: "What is six times seven?" } })).status, 409);
});

// EXPERIMENTAL (a Codex pane, as pane-plane.test.mjs): a pane offers the server's web_search whatever its agent grants.
const MODE_2 = { AGENTRUN_EXPERIMENTAL_CODEX_TUI: "1", AGENTRUN_ARCHIL_REGION: "aws-us-east-1", ARCHIL_API_KEY: "fake-test-key", E2B_API_KEY: "fake-test-key" };

test("a capped pane naming web_search on a pick with no key starts, the pick left out saying why; the pane's own web_search answers that it does not run here, with nothing held, booked or sent", { timeout: 120_000 }, async (t) => {
  withEnv(t, MODE_2, ["AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE", ...KEYS]);
  const server = await serve(t, { runner: false });
  const saved = await server.api("POST", "/agents", agent("searcher", { computer: { kind: "sandbox", provider: "e2b" }, tools: ["web_search"], tool_settings: { web_search: { provider: "parallel" } } }));
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const pane = await server.api("POST", "/agents/searcher/runs", { input: { content: "" }, pane: "codex", max_cost_usd: 5 });
  assert.equal(pane.status, 202, `a capped pane is never refused for a pick it starts without: ${JSON.stringify(pane.body)}`);
  const launch = await launchOf(server.store, pane.body.run_id);
  assert.deepEqual(launch.toolsLeftOut, [{ tool: "web_search", why: `web_search is one of this agent's tools, and this run has none: ${PARALLEL_WORDS}` }]);
  // The pane keeps its web pair: its web_search resolves on the plane as the pick does, unavailable, and its web_fetch runs.
  assert.match(launch.plane?.web_search ?? "", /^unavailable: /, JSON.stringify(launch.plane));
  assert.equal(launch.plane?.web_fetch, "firecrawl-keyless");
  // The pane's MCP web_search, as the pane's loop serves it (booked on the run's ledger under the call): it answers why,
  // and nothing reaches a provider, is held on the ledger, or is booked.
  // Its env holds a Parallel key, as a runner's may: a call that got past the plane would be held, booked and sent on it.
  const env = { [TOOL_PLANE_ENV]: JSON.stringify(launch.plane), PARALLEL_API_KEY: "not-a-secret" };
  const sent = [];
  const fetched = globalThis.fetch;
  globalThis.fetch = async (url) => { sent.push(String(url)); throw new Error("no request leaves this test"); };
  t.after(() => { globalThis.fetch = fetched; });
  const held = [];
  const paid = { admit: async (request) => { held.push(["admit", request.name]); }, settle: async (id) => { held.push(["settle", id]); } };
  const web = bookedWeb({ web_search: (args, signal) => paneSearch(env, args, signal), web_fetch: (args, signal) => paneFetch(env, args, signal, (text) => text) }, (call) => ({ call, paid }));
  const answer = await web.web_search({ objective: "the latest Node.js 24", queries: ["node 24 release"] }, new AbortController().signal, "call-1");
  assert.deepEqual([sent, held], [[], []], "no request sent, no hold, no booking");
  assert.equal(answer.ok, false);
  assert.match(answer.text, /web_search does not run here: /, answer.text);
});

test("the tools a run starts without are its start check's (the env every other check of its start reads), never decided again on the plane's", async () => {
  const revision = { id: "r1", agentId: "a1", kind: "agentic", body: { instructions: "Search.", harness: "codex", model: "openai/gpt-5.5", tools: ["web_search", "read"], toolSettings: { web_search: { provider: "native" } }, skills: {} }, createdAt: 0 };
  const entry = { agent: { id: "a1", name: "Agent one", description: null, currentRevision: "r1", createdAt: 0, archivedAt: null }, revision, version: 1, revisions: 1, sizes: new Map() };
  const deps = (checked, planeEnv) => ({
    runBodyIssues: () => [],
    pinnedOf: async () => ({ revision, version: 1 }),
    inputIssuesOf: async () => [],
    explainRun: async (issues) => issues,
    told: (error) => error,
    runnable: async () => checked,
    readyFiles: async () => [],
    fallbackPlace: () => ({ mode: "runner" }),
    workflowTitle: (name) => `Workflow of ${name}`,
    serverSecrets: () => [],
    toolSettings: () => ({}),
    planeEnv: () => planeEnv,
    modelOf: () => undefined,
  });
  // The check left it out: the run has none of it, though the plane's env would run it (a priced search there).
  const why = "web_search is one of this agent's tools, and this run has none: the check's own words";
  const { launch: kept } = await prepareLaunch(deps({ leftOut: [{ tool: "web_search", why }] }, { PARALLEL_API_KEY: "not-a-secret" }), entry, { input: { content: "hi" }, max_cost_usd: 1 });
  // (The browser, on by default, is left out for want of a key here: the plane's env decides a default.)
  assert.deepEqual(kept.toolsLeftOut.filter((one) => one.tool !== "browser"), [{ tool: "web_search", why }]);
  assert.equal(kept.plane?.web_search, undefined, "not on its plane");
  // The check left nothing out: nothing is, though the plane's env has no priced search under the cap.
  const { launch: given } = await prepareLaunch(deps(undefined, {}), entry, { input: { content: "hi" }, max_cost_usd: 1 });
  assert.equal(given.toolsLeftOut?.find((one) => one.tool === "web_search"), undefined, "never decided again on the plane's env");
});

// Settings that could not be read are never a pick's: no start resolves them (planeFor never answers SETTINGS_NOT_READ;
// only a claim does, claim-plane.test.mjs), and a start over a stored row that does not read takes every default. Were a
// start to resolve them, the run check would leave the tool out with that why: this start says it does not.
test("a start over a stored tool-settings row that does not read leaves no web tool out, capped or not: its search and fetch take their defaults", { timeout: 60_000 }, async (t) => {
  withEnv(t, {}, KEYS);
  const { api, store } = await serve(t, { runner: false, openStore: async (options) => {
    const db = await openStore(options);
    await db.settings.put("tool-settings", "not an object of tools");
    return db;
  } });
  for (const cap of [undefined, 2]) {
    const id = cap === undefined ? "unread" : "unread-capped";
    const saved = await api("POST", "/agents", agent(id, { tools: ["web_search", "web_fetch", "read"], ...(cap !== undefined ? { max_cost_usd: cap } : {}) }));
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    assert.deepEqual(saved.body.warnings ?? [], [], `${id}: the save warns of no web tool`);
    const launch = await started(api, store, id);
    assert.deepEqual((launch.tools_left_out ?? []).filter((one) => one.tool !== "browser"), [], `${id}: no web tool is left out (the default browser is, for its keys alone)`);
    assert.deepEqual([launch.plane?.web_search, launch.plane?.web_fetch], ["firecrawl-keyless", "firecrawl-keyless"], `${id}: the defaults, never the settings' read: ${JSON.stringify(launch.plane)}`);
    assert.deepEqual(runRevision({ body: { tools: ["web_search", "web_fetch", "read"] } }, readLaunchBody(launch)).body.tools, ["web_search", "web_fetch", "read"], `${id}: every tool is the run's`);
  }
});

test("a workflow whose model node takes web_search picked on Parallel with no key, set to deny: no save warning, the run starts with nothing left out, and the node's call is answered denied, never that it does not run here", { timeout: 120_000 }, async (t) => {
  withEnv(t, {}, KEYS);
  const { api, store } = await serve(t);
  const flow = answerFlow();
  flow.root.steps[0].tools = ["web_search"];
  const saved = await api("POST", "/agents", flowAgent("denied-node", flow, { tool_settings: { web_search: { provider: "parallel", permission: "deny" } } }));
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  assert.deepEqual(saved.body.warnings ?? [], [], "denied is no pick that does not run here: the save warns of nothing");
  const run = await api("POST", "/agents/denied-node/runs", { input: { question: "Search the web for widgets." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const launch = await launchOf(store, run.body.run_id);
  assert.equal(launch.toolsLeftOut, undefined, `nothing is left out: ${JSON.stringify(launch.toolsLeftOut)}`);
  assert.deepEqual(runRevision({ kind: "workflow", body: { tools: ["web_search"] } }, launch).body.tools, ["web_search"], "the node keeps the tool");
  const { rows, last } = await follow(api, run.body.run_id, ["completed", "failed"], { deadlineMs: 60_000 });
  assert.equal(last.status, "completed", JSON.stringify(last));
  const answered = rows.filter((row) => row.kind === "tool_result" && row.tool_name === "web_search");
  assert.equal(answered.length, 1, JSON.stringify(rows.map((row) => [row.kind, row.tool_name])));
  assert.equal(answered[0].tool_status, "failed");
  assert.match(answered[0].tool_result_preview, /^Permission denied: web_search is set to deny for this agent\. It was not run: nothing was sent and nothing was charged\./, "the gate's denial");
  assert.doesNotMatch(answered[0].tool_result_preview, /does not run here/, "never that it does not run here");
});
