// The web by default: an agentic run whose agent does not name web_search or web_fetch gets them anyway (default-tools.ts),
// as it gets the browser, decided at the run's start and kept in its launch, where an explicit grant would run here, on
// pi, codex and claude-agent alike. A deny (the agent's, the server's, or the run's own at its start) is the way to turn
// one off, and it holds on all three. They are the server's own web tools, never a catalog's, and a paid call books on
// the run's ledger as a named grant's does. No network: no provider is called.
import assert from "node:assert/strict";
import { test } from "node:test";
import { specFor, toolNames } from "./runner-spec-support.mjs";
import { agent, linkHarnesses, serve, withEnv } from "./support.mjs";

const { BY_DEFAULT, defaultTools, runRevision } = await import("../dist/default-tools.js");
const { TOOLS } = await import("../dist/tools.js");
const { cliRunSpecFromLaunch } = await import("../dist/runner/cli-run-spec.js");

const WEB = ["web_fetch", "web_search"];
const RUNNER = { mode: "runner" };
const SANDBOX = { mode: "sandbox", box: "docker" };
/** Test keys, no real ones. */
const BB = { BROWSERBASE_API_KEY: "fake-test-key", BROWSERBASE_PROJECT_ID: "fake-project" };
const KEYS = ["BROWSERBASE_API_KEY", "BROWSERBASE_PROJECT_ID", "KERNEL_API_KEY", "PARALLEL_API_KEY", "FIRECRAWL_API_KEY"];
/** An agent with a file reader that says nothing of the web. */
const PLAIN = { kind: "agentic", body: { instructions: "Answer.", tools: ["read"] } };
const HARNESS_IDS = ["pi", "codex", "claude-agent"];
const on = (harness, more = {}) => ({ ...PLAIN, body: { ...PLAIN.body, harness, ...more } });
const deny = (...tools) => Object.fromEntries(tools.map((tool) => [tool, { permission: "deny" }]));
const sorted = (list) => [...list].sort();

test("web_search, web_fetch and the browser are the tools on by default, and capabilities' catalog says so", () => {
  assert.deepEqual(sorted(BY_DEFAULT), sorted([...WEB, "browser"]));
  for (const tool of WEB) {
    assert.equal(TOOLS[tool].byDefault, true, tool);
    assert.equal(TOOLS[tool].nodes, true, `${tool} stays a workflow node's tool when a node names it`);
  }
  // Only the built-in web tools: no catalog tool (monid:, mcp:) is ever a default.
  assert.ok(BY_DEFAULT.every((tool) => !tool.includes(":")), JSON.stringify(BY_DEFAULT));
});

test("parity: pi, codex and claude-agent are given the same default set, on the runner and in a sandbox", () => {
  for (const place of [RUNNER, SANDBOX]) {
    const sets = HARNESS_IDS.map((harness) => sorted(defaultTools(BB, on(harness), place, {}).granted));
    for (const [index, harness] of HARNESS_IDS.entries()) assert.deepEqual(sets[index], sorted([...WEB, "browser"]), `${harness} in ${place.mode}`);
  }
  // With no browser key the web is still on, on every harness, and the browser is left out with why.
  for (const harness of HARNESS_IDS) {
    const { granted, leftOut } = defaultTools({}, on(harness), RUNNER, {});
    assert.deepEqual(sorted(granted), WEB, harness);
    assert.deepEqual(leftOut.map((one) => one.tool), ["browser"], harness);
  }
});

test("parity: a deny holds on all three, the agent's, the server's or the run's own, one tool at a time", () => {
  for (const harness of HARNESS_IDS) {
    for (const tool of WEB) {
      const others = sorted([...WEB, "browser"].filter((one) => one !== tool));
      const agents = defaultTools(BB, on(harness, { toolSettings: deny(tool) }), RUNNER, {});
      assert.deepEqual(sorted(agents.granted), others, `${harness}: the agent's deny of ${tool}`);
      assert.deepEqual(agents.leftOut, [], `${harness}: an opt-out is no drop`);
      assert.deepEqual(sorted(defaultTools(BB, on(harness), RUNNER, deny(tool)).granted), others, `${harness}: the server's deny of ${tool}`);
      const run = defaultTools(BB, on(harness), RUNNER, {}, { runSettings: deny(tool) });
      assert.deepEqual(sorted(run.granted), others, `${harness}: the run's deny of ${tool}`);
      assert.deepEqual(run.leftOut, [{ tool, why: `${tool} is on by default, and this run has none: its start denied it (tool_settings.${tool})` }], harness);
    }
    assert.deepEqual(defaultTools(BB, on(harness, { toolSettings: deny(...WEB, "browser") }), RUNNER, {}), { granted: [], leftOut: [] }, `${harness}: all three denied`);
  }
});

test("a provider picked off, or picked with no key, leaves the tool out with why, never a refused run", () => {
  const off = defaultTools({}, PLAIN, RUNNER, { web_search: { provider: "off" } });
  assert.ok(!off.granted.includes("web_search"), JSON.stringify(off));
  assert.ok(off.granted.includes("web_fetch"), "the other web tool stays on");
  const why = off.leftOut.find((one) => one.tool === "web_search")?.why;
  assert.match(why ?? "", /^web_search is on by default, and this run has none: /, JSON.stringify(off.leftOut));
  const keyless = defaultTools({}, PLAIN, RUNNER, { web_fetch: { provider: "parallel" } });
  assert.ok(!keyless.granted.includes("web_fetch"), JSON.stringify(keyless));
  assert.match(keyless.leftOut.find((one) => one.tool === "web_fetch")?.why ?? "", /PARALLEL_API_KEY/);
});

test("under a spend cap, a default web_search on the server's native ceiling is left out with the ceiling's reason, keys or none, and the run is never refused; an agent's own native pick with no ceiling searches on a priced key, else is left out saying which keys", () => {
  const keyed = { FIRECRAWL_API_KEY: "fake-test-key", PARALLEL_API_KEY: "fake-test-key" };
  for (const harness of ["claude-agent", "codex"]) {
    const ceiling = defaultTools(keyed, on(harness), RUNNER, { web_search: { provider: "native" } }, { capped: true });
    assert.ok(!ceiling.granted.includes("web_search"), `${harness}: ${JSON.stringify(ceiling)}`);
    assert.ok(ceiling.granted.includes("web_fetch"), `${harness}: the other web tool stays on`);
    assert.match(ceiling.leftOut.find((one) => one.tool === "web_search")?.why ?? "", /^web_search is on by default, and this run has none: no native search for .* under a spend cap.*, and the server's setting, native, is a ceiling: no other search is used in its place/, `${harness}: ${JSON.stringify(ceiling.leftOut)}`);
    assert.ok(defaultTools(keyed, on(harness), RUNNER, { web_search: { provider: "native" } }).granted.includes("web_search"), `${harness} uncapped: its native search`);

    const own = (env) => defaultTools(env, on(harness, { toolSettings: { web_search: { provider: "native" } } }), RUNNER, {}, { capped: true });
    assert.ok(own({ FIRECRAWL_API_KEY: "fake-test-key" }).granted.includes("web_search"), `${harness}: its own native pick under a cap, Firecrawl's key: granted`);
    const none = own({});
    assert.ok(!none.granted.includes("web_search"), `${harness}: ${JSON.stringify(none)}`);
    assert.match(none.leftOut.find((one) => one.tool === "web_search")?.why ?? "", /and no priced search to use instead: it needs a Firecrawl key/, `${harness}: ${JSON.stringify(none.leftOut)}`);
  }
});

test("an agent that names a web tool keeps its explicit grant, and a workflow gets none", () => {
  const named = defaultTools(BB, { ...PLAIN, body: { ...PLAIN.body, tools: ["read", "web_search"] } }, RUNNER, {});
  assert.deepEqual(sorted(named.granted), ["browser", "web_fetch"], "web_search is its own grant, not a default");
  assert.deepEqual(defaultTools(BB, { kind: "workflow", body: { tools: [] } }, RUNNER, {}), { granted: [], leftOut: [] });
  const row = { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", tools: ["read"] } };
  assert.deepEqual(runRevision(row, { defaultTools: WEB }).body.tools, ["read", ...WEB], "a run's tools are its definition's and its defaults");
});

// ---- the run spec on each harness -----------------------------------------------------------------------------------

/** The run's one ledger, as the adapter loop hands it: a web call's paid step books on it. */
const LEDGER = { paid: { admit: async () => {}, settle: async () => {} } };
const DEAD = "http://127.0.0.1:9";
const linked = async (_server, _seal, dir) => linkHarnesses(dir);
const SPECS = {
  pi: { body: {}, launch: {}, env: {} },
  codex: { before: linked, build: cliRunSpecFromLaunch, body: { harness: "codex" }, launch: { harness: "codex", model: { provider: "openai", modelId: "gpt-6.1-sol" } }, env: { AGENT_MODEL_BASE_URL: `${DEAD}/v1`, AGENT_MODEL: "gpt-6.1-sol", AGENT_MODEL_API_KEY: "not-a-secret", AGENT_MODEL_PRICE: "1,2,0.5" } },
  "claude-agent": { before: linked, build: cliRunSpecFromLaunch, body: { harness: "claude-agent" }, launch: { harness: "claude-agent", model: { provider: "anthropic", modelId: "claude-opus-5-5" } }, env: { ANTHROPIC_API_KEY: "not-a-secret", ANTHROPIC_BASE_URL: DEAD } },
};
const offered = (names, tool) => names.some((one) => one === tool || one.endsWith(`__${tool}`));

for (const [name, given] of Object.entries(SPECS)) {
  test(`${name}: a run its start gave the web by default offers web_search and web_fetch; one whose start did not offers neither`, { timeout: 120_000 }, async (t) => {
    const spec = async (launch) => {
      const { spec: built } = await specFor(t, { ...given, body: { ...given.body, tools: ["read"] }, launch: { ...given.launch, plane: { web_search: "firecrawl-keyless", web_fetch: "firecrawl-keyless" }, ...launch }, ledger: LEDGER });
      t.after(() => built.release?.());
      return toolNames(built);
    };
    const withWeb = await spec({ defaultTools: WEB });
    for (const tool of WEB) assert.ok(offered(withWeb, tool), `${tool} is offered on ${name}: ${JSON.stringify(withWeb)}`);
    const without = await spec({});
    for (const tool of WEB) assert.ok(!offered(without, tool), `no ${tool} on ${name} without the default: ${JSON.stringify(without)}`);
  });
}

// ---- the run's start, through the API -------------------------------------------------------------------------------

test("through the API: an agent that names no web tool gets both at its next run, kept in its launch; one that denies them gets neither", { timeout: 90_000 }, async (t) => {
  withEnv(t, {}, KEYS);
  const { api, store } = await serve(t);
  const tools = (await api("GET", "/capabilities")).body.tools;
  for (const tool of WEB) assert.equal(tools.find((one) => one.name === tool).by_default, true, `capabilities mark ${tool} on by default`);
  assert.equal((await api("POST", "/agents", agent("plain", { instructions: "Answer.", tools: ["read"] }))).status, 201);
  assert.equal((await api("POST", "/agents", agent("off", { instructions: "Answer.", tools: ["read"], tool_settings: deny(...WEB) }))).status, 201);
  const launched = async (id) => {
    const started = await api("POST", `/agents/${id}/runs`, { input: { content: "Say hello." } });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    return (await store.runs.launch(started.body.run_id)).body;
  };
  const plain = await launched("plain");
  assert.deepEqual(sorted(plain.default_tools ?? []), WEB, "its launch keeps the defaults it got");
  for (const tool of WEB) assert.ok(plain.plane?.[tool], `its plane resolved ${tool}: ${JSON.stringify(plain.plane)}`);
  assert.deepEqual((await api("GET", "/agents/plain")).body.definition.tools, ["read"], "nothing was written back");
  const off = await launched("off");
  assert.equal(off.default_tools?.some((tool) => WEB.includes(tool)) ?? false, false, "denied: no web default");
  assert.equal(off.tools_left_out?.some((one) => WEB.includes(one.tool)) ?? false, false, "an opt-out is no drop");
});

test("an agent that grants a Monid endpoint doing a web tool's work keeps it: its run gets no default for that work", () => {
  const withGrants = (...grants) => defaultTools(BB, on("pi", { tools: ["read", ...grants] }), RUNNER, {});
  const research = withGrants("monid:exa/agent/runs");
  assert.deepEqual(sorted(research.granted), ["browser", "web_fetch"], JSON.stringify(research));
  assert.deepEqual(research.leftOut, [{ tool: "web_search", why: "web_search is on by default, and this run has none: its agent grants monid:exa/agent/runs, which does its work" }]);
  const reader = withGrants("monid:exa/contents");
  assert.deepEqual(sorted(reader.granted), ["browser", "web_search"], JSON.stringify(reader));
  assert.equal(reader.leftOut[0]?.tool, "web_fetch");
  // A whole provider whose endpoints search and read pages displaces both.
  const provider = withGrants("monid:exa/*");
  assert.deepEqual(provider.granted, ["browser"], JSON.stringify(provider));
  assert.deepEqual(sorted(provider.leftOut.map((one) => one.tool)), WEB);
  // A Monid endpoint that does neither leaves both on.
  assert.deepEqual(sorted(withGrants("monid:apollo/people/search").granted), sorted([...WEB, "browser"]));
});
