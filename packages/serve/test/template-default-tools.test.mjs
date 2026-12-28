// A template package that makes its agent without a tool every agent gets by default (`tool_policy: {web_fetch: deny}`,
// default-tools.ts): apply writes the deny an owner would set, so no run of the agent has the tool, on pi, codex and
// claude-agent, a codemode script's tools included; the owner can take it away again; and an export writes it back. The
// bundled code-review and code-review-composio deny all three. No network: no provider is called.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { parse as parseYaml } from "yaml";
import { specFor, toolNames } from "./runner-spec-support.mjs";
import { linkHarnesses, scratch, serve, withEnv } from "./support.mjs";

const { BY_DEFAULT, defaultTools } = await import("../dist/default-tools.js");
const { compiled, readPackage, readPackages } = await import("../dist/templates.js");
const { agentPackage } = await import("../dist/agent-package.js");
const { metaTools } = await import("../dist/runner/meta-tools.js");
const { cliRunSpecFromLaunch } = await import("../dist/runner/cli-run-spec.js");

const THREE = ["web_fetch", "web_search", "browser"];
const DENIED = Object.fromEntries(THREE.map((tool) => [tool, { permission: "deny" }]));
const BB = { BROWSERBASE_API_KEY: "fake-test-key", BROWSERBASE_PROJECT_ID: "fake-project" };
const KEYS = [...Object.keys(BB), "KERNEL_API_KEY", "PARALLEL_API_KEY", "FIRECRAWL_API_KEY"];
const RUNNER = { mode: "runner" };
const REPO = { owner: "example", repo: "shop" };
const sorted = (list) => [...list].sort();

function packageAt(dir, { tools = "[read]", policy } = {}) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "agent.md"), `---\nname: ${dir.split("/").at(-1)}\nversion: 1.0.0\ndescription: Reads its folder.\ntools: ${tools}\n${policy ? `tool_policy: ${policy}\n` : ""}learning: false\n---\nRead.\n`);
  return dir;
}
const definitionOf = (p, parameters = {}) => compiled(p, parameters, { mcp: [], defaultTools: [], grants: [] }).agent.definition;
const reviewer = (name) => definitionOf(readPackages().find((p) => p.name === name), REPO);

test("a package denies each default tool by name: its agent's tool settings hold the deny and nothing else; one that denies nothing is made as before", async (t) => {
  assert.deepEqual(sorted(BY_DEFAULT), sorted(THREE), "a new default tool is a new name in tool_policy: add it to templates.ts DefaultTool and here");
  for (const tool of THREE) {
    const p = readPackage(packageAt(join(await scratch(t), "reader"), { policy: `{ ${tool}: deny }` }));
    assert.deepEqual(p.toolPolicy, { [tool]: "deny" });
    assert.deepEqual(definitionOf(p).tool_settings, { [tool]: { permission: "deny" } });
  }
  assert.equal(definitionOf(readPackage(packageAt(join(await scratch(t), "reader")))).tool_settings, undefined);
});

test("a package's deny is refused where it says nothing or contradicts itself: another value, a tool the package grants, or a tool no agent gets by default", async (t) => {
  const refused = async (options) => {
    try {
      readPackage(packageAt(join(await scratch(t), "reader"), options));
    } catch (error) {
      return error.problems.join("\n");
    }
    return "";
  };
  assert.match(await refused({ policy: "{ web_search: allow }" }), /tool_policy\.web_search is deny: every agent gets web_search by default/);
  assert.match(await refused({ tools: "[read, web_fetch]", policy: "{ web_fetch: deny }" }), /tool_policy\.web_fetch: the package's tools grant web_fetch, which this denies/);
  assert.match(await refused({ policy: "{ write: deny }" }), /tool_policy is \{bash\?.*web_fetch\?: deny.*at least one/);
});

test("an agent that denies default tools exports them in tool_policy, and the package reads back the same; a deny of any other tool is not written there", async (t) => {
  const pkg = agentPackage({
    agent: { id: "agent-reader", name: "Reader", description: "Reads its folder." },
    definition: { version: 1, harness: "pi", model: "anthropic/claude-sonnet-5-6", tools: ["read"], tool_settings: { ...DENIED, write: { permission: "deny" } }, instructions: "Read." },
    skills: {}, template: null, origin: undefined, servers: new Map(), triggers: [], signIns: [], now: Date.now(),
  });
  const policy = Object.fromEntries(THREE.map((tool) => [tool, "deny"]));
  assert.deepEqual(parseYaml(pkg.files.find((f) => f.path === "agent.md").content.split("---\n")[1]).tool_policy, policy);
  const dir = join(await scratch(t), pkg.name);
  for (const file of pkg.files) {
    mkdirSync(dirname(join(dir, file.path)), { recursive: true });
    writeFileSync(join(dir, file.path), file.content);
  }
  assert.deepEqual(definitionOf(readPackage(dir)).tool_settings, DENIED);
});

// ---- the code-review templates' agents -------------------------------------------------------------------------------

const DEAD = "http://127.0.0.1:9";
const linked = async (_server, _seal, dir) => linkHarnesses(dir);
const LEDGER = { paid: { admit: async () => {}, settle: async () => {} } };
const SPECS = {
  pi: { body: {}, launch: {}, env: {} },
  codex: { before: linked, build: cliRunSpecFromLaunch, body: { harness: "codex" }, launch: { harness: "codex", model: { provider: "openai", modelId: "gpt-6.1-sol" } }, env: { AGENT_MODEL_BASE_URL: `${DEAD}/v1`, AGENT_MODEL: "gpt-6.1-sol", AGENT_MODEL_API_KEY: "not-a-secret", AGENT_MODEL_PRICE: "1,2,0.5" } },
  "claude-agent": { before: linked, build: cliRunSpecFromLaunch, body: { harness: "claude-agent" }, launch: { harness: "claude-agent", model: { provider: "anthropic", modelId: "claude-sonnet-5-6" } }, env: { ANTHROPIC_API_KEY: "not-a-secret", ANTHROPIC_BASE_URL: DEAD } },
};
const BROWSER_TOOLS = ["snapshot", "run", "screenshot", "browser_read"];
const webOf = (names) => names.map((name) => name.split("__").at(-1)).filter((name) => ["web_fetch", "web_search", ...BROWSER_TOOLS].includes(name));

for (const template of ["code-review", "code-review-composio"]) for (const [name, given] of Object.entries(SPECS)) {
  test(`${name}: an agent installed from ${template} has no web_fetch, web_search or browser, as a tool or in a codemode script; without the denies the same agent has them`, { timeout: 120_000 }, async (t) => {
    const { tool_settings: toolSettings } = reviewer(template);
    // Its start's decision, then its run made from it, as the runner makes it.
    const run = async (settings) => {
      const body = { ...given.body, tools: ["read"], toolSettings: settings };
      const { granted } = defaultTools(BB, { kind: "agentic", body: { instructions: "Review.", ...body } }, RUNNER, {});
      const plane = { web_search: "firecrawl-keyless", web_fetch: "firecrawl-keyless", browser: "browserbase" };
      const { spec } = await specFor(t, { ...given, body, launch: { ...given.launch, plane: Object.fromEntries(granted.map((tool) => [tool, plane[tool]])), ...(granted.length ? { defaultTools: granted } : {}) }, keys: BB, ledger: LEDGER });
      t.after(() => spec.release?.());
      // A codemode script's tools, made of the run's as the session makes them (adapter-loop.ts).
      const codemode = metaTools({ tools: () => spec.session.tools, granted: async () => true, codemode: true, discovery: { search: false, call: false } }).find((tool) => tool.name === "codemode");
      const nested = { call: async (called) => assert.fail(`the script called ${called}`), memo: async (_key, value) => value };
      const script = await codemode.call({ script: "return ALL_TOOLS.map((one) => one.name);" }, { signal: new AbortController().signal, nested });
      return { granted, tools: toolNames(spec), scripted: script.structured ?? JSON.parse(script.text) };
    };
    const without = await run(toolSettings);
    assert.deepEqual(without.granted, [], "its start gives it none");
    assert.deepEqual(webOf(without.tools), [], JSON.stringify(without.tools));
    assert.ok(without.scripted.includes("read"), JSON.stringify(without.scripted));
    assert.deepEqual(webOf(without.scripted), [], JSON.stringify(without.scripted));
    const { bash, ...rest } = toolSettings;
    assert.deepEqual(rest, DENIED, "the template's denies are all it says beside bash's policy");
    const having = await run(bash ? { bash } : undefined);
    assert.deepEqual(sorted(having.granted), sorted(THREE));
    for (const tool of ["web_fetch", "web_search"]) assert.ok(webOf(having.tools).includes(tool) && webOf(having.scripted).includes(tool), `${tool}: ${JSON.stringify([having.tools, having.scripted])}`);
  });
}

test("through the API: an agent installed from a package that denies the three starts with none; its owner turns one on again and the next run has it; a package that denies nothing installs as before", { timeout: 120_000 }, async (t) => {
  withEnv(t, {}, KEYS);
  const templates = join(await scratch(t), "templates");
  packageAt(join(templates, "plain-reader"));
  packageAt(join(templates, "closed-reader"), { policy: "{ web_fetch: deny, web_search: deny, browser: deny }" });
  const { api, store } = await serve(t, { templates });
  const applied = async (name) => {
    const made = await api("POST", `/templates/${name}/apply`, {});
    assert.equal(made.status, 201, JSON.stringify(made.body));
    return made.body.agent_id;
  };
  const launched = async (id) => {
    const started = await api("POST", `/agents/${id}/runs`, { input: { content: "Say hello." } });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    const { body } = await store.runs.launch(started.body.run_id);
    return { given: sorted(body.default_tools ?? []), leftOut: sorted((body.tools_left_out ?? []).map((one) => one.tool)) };
  };
  assert.deepEqual((await api("GET", "/templates/closed-reader")).body.template.tool_policy, { web_fetch: "deny", web_search: "deny", browser: "deny" });
  const plain = await applied("plain-reader");
  assert.equal((await api("GET", `/agents/${plain}`)).body.definition.tool_settings, undefined, "nothing denied, nothing written");
  assert.deepEqual(await launched(plain), { given: ["web_fetch", "web_search"], leftOut: ["browser"] });
  const closed = await applied("closed-reader");
  const { definition } = (await api("GET", `/agents/${closed}`)).body;
  assert.deepEqual(definition.tool_settings, DENIED);
  assert.deepEqual(await launched(closed), { given: [], leftOut: [] }, "none given, and none left out by chance");
  // Its owner takes one deny away.
  const { web_fetch: _, ...kept } = DENIED;
  const { version: _version, ...own } = definition;
  const saved = await api("PUT", `/agents/${closed}/definition`, { definition: { ...own, tool_settings: kept } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(await launched(closed), { given: ["web_fetch"], leftOut: [] }, "turned on again");
});
