// The tool plane: the capabilities a grant may name, the resolver (the user's pick, then the native tool, then the
// kernel's keyless fallback), the server's tool settings (GET/PUT /v2/settings/tools, kept in the data directory), an
// agent's own (definition.tool_settings), capabilities' tools (the one catalog) and an agent's projection of it (GET
// /v2/agents/{id}'s tools), each answer as the served document says.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { BOUND_TOOLS, TOOLS, toolsView } from "../dist/tools.js";
import { autoWeb, CAPABILITIES, claimPlane, DEFAULT_WEB_ORDER, DENIED, explainCapability, explainsView, fetchChainOf, FIRECRAWL_FETCH, handsJevWeb, handsParallel, NATIVE_ASKS, NO_PARALLEL_KEY, planeFor, PROVIDERS, recheckPlane, relaunchPlane, SEARCH_OFF, searchChainOf, settingsIssues, TOOL_SETTINGS_KEY } from "../dist/tool-plane.js";
import { builtinFacts, resolveOnBuiltin } from "./gate-support.mjs";
import { tableTools } from "../dist/tool-list.js";
import { openSqliteStore, STORE_FILE } from "../dist/store/sqlite/store.js";
import { CANARY } from "./fixtures/faux-parallel.mjs";
import { schemaProblems } from "./schema-support.mjs";
import { agent, answerFlow, flowAgent, follow, launchOf, scratch, serve, withEnv } from "./support.mjs";
import { blockersOf } from "../dist/runnable.js";

const base = { gateway: false, parallelKey: false };
/** auto's order in the resolver's words (tool-plane.ts autoWords): Firecrawl first, Parallel only where the server holds its key. */
const FIRST = "Firecrawl on the run's own Firecrawl key where it carries one (paid on its owner's Firecrawl account) or on the server's, else Firecrawl's free keyless service";
const autoSearch = (from) => `${FIRST}${from ? `, then Parallel on your Parallel key (${from})` : ""}, keyless Exa last`;
const autoFetch = (from) => `${FIRST}${from ? `, then Parallel's extract on your Parallel key (${from})` : ""}, the guarded direct fetch last. web_fetch sends each URL to Firecrawl (never a private or local one); choose kernel to fetch directly`;

test("a vendor picked without its key: capabilities' why names Settings → API Keys first, then the variable, as the reason does; the stored value is unchanged", () => {
  const parallel = explainCapability("web_search", { ...base, harness: "pi", pick: "parallel" });
  assert.equal(parallel.resolves, "unavailable: parallel picked, no PARALLEL_API_KEY", "the plane keeps its own value");
  assert.equal(parallel.why, "Parallel is picked, and it needs a Parallel key: save one in Settings → API Keys (or set PARALLEL_API_KEY where the server starts)");
  const kernel = explainCapability("browser", { ...base, harness: "pi", pick: "kernel", browserKeys: { browserbase: false, kernel: false } });
  assert.equal(kernel.resolves, "unavailable: kernel picked, no KERNEL_API_KEY");
  assert.equal(kernel.why, "Kernel is picked, and it needs a Kernel key: save one in Settings → API Keys (or set KERNEL_API_KEY where the server starts)");
  const browserbase = explainCapability("browser", { ...base, harness: "pi", pick: "browserbase", browserKeys: { browserbase: false, kernel: true } });
  assert.equal(browserbase.why, "Browserbase is picked, and it needs a Browserbase key: save one in Settings → API Keys (or set BROWSERBASE_API_KEY and BROWSERBASE_PROJECT_ID where the server starts)");
});

test("the capabilities a grant may name are tools the table binds, the call-only tools not among them; web_search and web_fetch each offer their providers, the default first", () => {
  assert.deepEqual([...CAPABILITIES], ["read", "write", "edit", "web_search", "web_fetch", "browser", "ask_person"]);
  for (const name of CAPABILITIES) assert.ok(BOUND_TOOLS.includes(name), name);
  for (const name of ["pdf_pages", "llm", "monid:faux/person/enrich"]) assert.ok(!CAPABILITIES.includes(name), name);
  assert.deepEqual(PROVIDERS, { web_search: ["auto", "native", "firecrawl-keyless", "exa-keyless", "parallel", "off"], web_fetch: ["auto", "firecrawl-keyless", "kernel", "parallel"], browser: ["auto", "browserbase", "kernel", "chrome"] });
});

test("the resolver: the agent's pick over the server's; auto is agentrun's own search on every harness, auto's Firecrawl-led order (keyless Exa last), a harness's own search or pi's hosted one an explicit pick; native is native only; web_fetch auto's Firecrawl-led order; Parallel only with its key, never in its place", () => {
  const search = (input) => resolveOnBuiltin("web_search", { ...base, ...input });
  assert.equal(search({ harness: "claude-agent" }), "firecrawl", "on claude-agent auto skips Claude's own search: an explicit pick");
  assert.equal(search({ harness: "claude-agent", override: "native" }), "native", "Claude's own search, picked");
  assert.equal(search({ harness: "codex" }), "firecrawl", "codex on auto: Codex's own search an explicit pick");
  assert.equal(search({ harness: "codex", pick: "native" }), "native", "Codex's own search, picked");
  assert.equal(search({ harness: "codex", capped: true }), "firecrawl", "under a spend cap, Codex's search request has no input bound: keyless Firecrawl");
  assert.equal(search({ harness: "claude-agent", capped: true }), "firecrawl", "under a spend cap, Claude's own search has per-use fees the cap cannot reserve: keyless Firecrawl");
  assert.equal(search({ harness: "pi", model: "anthropic/claude-sonnet-5-5" }), "firecrawl", "pi on Anthropic, auto: its hosted search an explicit pick");
  assert.equal(search({ harness: "pi", model: "openai/gpt-6.1-sol" }), "firecrawl", "pi on OpenAI, auto: its hosted search an explicit pick");
  assert.equal(search({ harness: "pi", model: "anthropic/claude-sonnet-5-5", pick: "native" }), "native", "Anthropic's hosted search, picked");
  assert.equal(search({ harness: "pi", model: "google/gemini-2.5-pro" }), "firecrawl", "a provider with no hosted search here");
  assert.equal(search({ harness: "pi" }), "firecrawl", "no model named");
  assert.equal(search({ harness: "pi", model: "anthropic/claude-sonnet-5-5", gateway: true }), "firecrawl", "behind a gateway");
  assert.equal(search({ harness: "codex", gateway: true }), "firecrawl");
  // OpenCode has no search of its own (its model requests carry no provider-hosted tool), whatever its model: keyless Exa,
  // or on auto the server's Parallel key.
  assert.equal(search({ harness: "opencode", model: "openai/gpt-6.1-sol" }), "firecrawl", "OpenCode has no native search");
  assert.equal(search({ harness: "opencode", model: "openai/gpt-6.1-sol", pick: "native" }), "unavailable: no native search for opencode, whose model requests carry no provider-hosted tool");
  assert.equal(search({ harness: "opencode", model: "openai/gpt-6.1-sol", parallelKey: true }), "firecrawl", "auto is Firecrawl first, the server's Parallel key behind keyless Firecrawl");
  assert.equal(search({ harness: "opencode", model: "openai/gpt-6.1-sol", pick: "parallel", parallelKey: true }), "parallel", "Parallel when picked, with its key");
  assert.equal(search({ harness: "claude-agent", gateway: true, override: "native" }), "native", "Claude's model never goes through the other gateway");
  assert.equal(search({ harness: "claude-agent", pick: "exa-keyless" }), "exa-keyless", "a pick over the native one");
  assert.equal(search({ harness: "pi", pick: "parallel" }), "unavailable: parallel picked, no PARALLEL_API_KEY", "never a silent fallback");
  assert.equal(search({ harness: "pi", pick: "parallel", parallelKey: true }), "parallel");
  assert.equal(search({ harness: "claude-agent", override: "native", pick: "parallel", parallelKey: true }), "native", "the agent's own over the server's");
  assert.equal(search({ harness: "codex", pick: "parallel", parallelKey: true }), "parallel");
  // native picked: native only, never keyless Exa in its place.
  assert.equal(search({ harness: "pi", model: "anthropic/claude-sonnet-5-5", pick: "native" }), "native");
  assert.equal(search({ harness: "pi", model: "google/gemini-2.5-pro", pick: "native" }), "unavailable: no native search for google/gemini-2.5-pro");
  assert.equal(search({ harness: "pi", pick: "native" }), "unavailable: no native search for a model with none named");
  assert.equal(search({ harness: "pi", model: "anthropic/claude-sonnet-5-5", gateway: true, pick: "native" }), "unavailable: no native search for pi behind a gateway");
  assert.equal(search({ harness: "codex", override: "native" }), "native");
  assert.equal(search({ harness: "codex", capped: true, override: "native" }), "unavailable: no native search for codex under a spend cap");
  assert.equal(search({ harness: "claude-agent", capped: true, override: "native" }), "unavailable: no native search for claude-agent under a spend cap: Claude's own search has per-use fees a spend cap cannot reserve yet, so web_search works under a cap through the default provider, auto");
  assert.equal(search({ harness: "codex", gateway: true, override: "native" }), "unavailable: no native search for codex behind a gateway");
  // off: nothing is searched, on any harness, whatever else is picked or held.
  for (const harness of ["pi", "claude-agent", "codex"]) assert.equal(search({ harness, pick: "off", parallelKey: true }), "unavailable: web_search is turned off in settings");
  assert.equal(search({ harness: "pi", override: "off", pick: "parallel", parallelKey: true }), "unavailable: web_search is turned off in settings", "the agent's off over the server's pick");
  assert.equal(search({ harness: "claude-agent", gateway: true, pick: "native" }), "native");
  assert.equal(search({ harness: "pi", model: "google/gemini-2.5-pro", pick: "auto" }), "firecrawl", "auto, said, is the default");
  for (const harness of ["pi", "claude-agent", "codex"]) {
    assert.equal(resolveOnBuiltin("web_fetch", { ...base, harness }), "firecrawl", harness);
    assert.equal(resolveOnBuiltin("web_fetch", { ...base, harness, override: "parallel", parallelKey: true }), "parallel", harness);
  }
});

test("auto where the server holds Parallel's key: the pick, then auto's Firecrawl-led order with Parallel behind keyless Firecrawl, on every harness; native picked is native only and a pick of exa-keyless is Exa; web_fetch is Firecrawl first, Parallel then the guarded direct fetch behind it", () => {
  const search = (input) => resolveOnBuiltin("web_search", { ...base, parallelKey: true, ...input });
  assert.equal(search({ harness: "pi", model: "google/gemini-2.5-pro" }), "firecrawl", "a model with no hosted search");
  assert.equal(search({ harness: "pi" }), "firecrawl", "no model named");
  assert.equal(search({ harness: "pi", model: "anthropic/claude-sonnet-5-5", gateway: true }), "firecrawl", "pi behind a gateway");
  assert.equal(search({ harness: "codex", gateway: true }), "firecrawl", "codex behind a gateway");
  assert.equal(search({ harness: "codex", capped: true }), "firecrawl", "codex under a spend cap");
  assert.equal(search({ harness: "claude-agent", capped: true }), "firecrawl", "claude-agent under a spend cap: never Claude's own search");
  assert.equal(search({ harness: "pi", model: "google/gemini-2.5-pro", pick: "auto" }), "firecrawl", "auto, said");
  // A native search is never auto: the key is used on every harness. A native search is an explicit pick (native), which
  // stays native, and refused under a cap as before.
  assert.equal(search({ harness: "claude-agent" }), "firecrawl", "claude-agent on auto: the key");
  assert.equal(search({ harness: "claude-agent", pick: "native" }), "native");
  assert.equal(search({ harness: "claude-agent", capped: true, pick: "native" }), "unavailable: no native search for claude-agent under a spend cap: Claude's own search has per-use fees a spend cap cannot reserve yet, so web_search works under a cap through the default provider, auto");
  assert.equal(search({ harness: "codex" }), "firecrawl", "codex on auto: the key");
  assert.equal(search({ harness: "pi", model: "anthropic/claude-sonnet-5-5" }), "firecrawl", "pi on Anthropic, auto: the key");
  assert.equal(search({ harness: "pi", model: "openai/gpt-6.1-sol" }), "firecrawl", "pi on OpenAI, auto: the key");
  assert.equal(search({ harness: "codex", pick: "native" }), "native");
  assert.equal(search({ harness: "pi", model: "openai/gpt-6.1-sol", pick: "native" }), "native");
  // A pick is the pick: native only, keyless Exa keyless, off off.
  assert.equal(search({ harness: "pi", model: "google/gemini-2.5-pro", pick: "native" }), "unavailable: no native search for google/gemini-2.5-pro");
  assert.equal(search({ harness: "codex", gateway: true, override: "native" }), "unavailable: no native search for codex behind a gateway");
  assert.equal(search({ harness: "pi", model: "google/gemini-2.5-pro", pick: "exa-keyless" }), "exa-keyless");
  assert.equal(search({ harness: "codex", gateway: true, override: "exa-keyless", pick: "parallel" }), "exa-keyless", "the agent's exa-keyless over the server's parallel");
  assert.equal(search({ harness: "pi", pick: "off" }), "unavailable: web_search is turned off in settings");
  assert.equal(resolveOnBuiltin("web_fetch", { ...base, parallelKey: true, harness: "pi" }), "firecrawl", "web_fetch's auto with the server's Parallel key is Firecrawl first, Parallel then the guarded direct fetch behind it");
});

test("the server's kernel for web_fetch and native for web_search are a ceiling an agent's pick cannot raise: a pick of keyless Firecrawl, keyless Exa or auto is kept on the server, the why says so, and a run's plane, its capabilities and its claim agree", () => {
  const kept = (capability, override, extra = {}) => explainCapability(capability, { ...base, harness: "pi", pick: capability === "web_fetch" ? "kernel" : "native", override, ...extra });
  for (const override of ["firecrawl-keyless", "auto"]) {
    assert.deepEqual(kept("web_fetch", override), { resolves: "kernel", why: `the server's setting, kernel, is a ceiling over this agent's pick of ${override}; the guarded direct fetch, picked in settings` }, override);
  }
  for (const override of ["firecrawl-keyless", "exa-keyless", "auto"]) {
    assert.equal(kept("web_search", override, { model: "anthropic/claude-sonnet-5-5" }).resolves, "native", `${override} on a model with its own search`);
    assert.deepEqual(kept("web_search", override, { gateway: true }), { resolves: "unavailable: no native search for pi behind a gateway", why: `the server's setting, native, is a ceiling over this agent's pick of ${override}; no native search for pi behind a gateway` }, `${override} with no native search: unavailable, never keyless`);
  }
  assert.equal(explainCapability("web_fetch", { ...base, harness: "pi", override: "firecrawl-keyless" }).resolves, "firecrawl-keyless", "no ceiling set: the agent's pick");
  assert.equal(explainCapability("web_search", { ...base, harness: "pi", gateway: true, pick: "parallel", parallelKey: true, override: "exa-keyless" }).resolves, "exa-keyless", "a server pick that is no ceiling (Parallel server-wide): the agent's over it");
  assert.equal(explainCapability("web_search", { ...base, harness: "pi", pick: "parallel", parallelKey: true }).resolves, "parallel", "the operator can still set Parallel server-wide");

  const env = { AGENT_MODEL: "anthropic/claude-sonnet-5-5", AGENT_MODEL_BASE_URL: "https://gateway.example/v1" };
  const ceilings = { web_fetch: { provider: "kernel" }, web_search: { provider: "native" } };
  const tooling = { tools: ["web_search", "web_fetch"], overrides: { web_search: { provider: "exa-keyless" }, web_fetch: { provider: "firecrawl-keyless" } } };
  assert.deepEqual(planeFor(env, tooling, ceilings), { web_search: "unavailable: no native search for pi behind a gateway", web_fetch: "kernel" }, "the run's plane: nothing keyless");
  assert.equal(explainsView(env, ceilings, tooling.overrides).web_fetch.resolves.pi, "kernel", "capabilities agree with the plane");
  const saved = { web_search: "exa-keyless", web_fetch: "firecrawl-keyless" };
  assert.deepEqual(claimPlane(saved, env, tooling, ceilings), { web_search: "unavailable: no native search for pi behind a gateway", web_fetch: "kernel" }, "a run kept on keyless before the ceiling was set: its claim under it");
  assert.equal(claimPlane(saved, env, tooling, {}), saved, "no ceiling: the kept plane itself");
});

test("the server's ceiling covers Parallel by name: under kernel for web_fetch or native for web_search, an agent that names parallel gets the server's setting, in its why, its plane and its claim; the operator who wants Parallel sets it server-wide", () => {
  const env = { AGENT_MODEL: "anthropic/claude-sonnet-5-5", PARALLEL_API_KEY: "not-a-secret" };
  const named = (capability, pick) => explainCapability(capability, { ...base, harness: "pi", parallelKey: true, model: "anthropic/claude-sonnet-5-5", pick, override: "parallel" });
  assert.deepEqual(named("web_fetch", "kernel"), { resolves: "kernel", why: "the server's setting, kernel, is a ceiling over this agent's pick of parallel; the guarded direct fetch, picked in settings" });
  const search = named("web_search", "native");
  assert.equal(search.resolves, "native", "native search on a model with its own");
  assert.match(search.why, /^the server's setting, native, is a ceiling over this agent's pick of parallel; /);
  assert.deepEqual(explainCapability("web_search", { ...base, harness: "pi", gateway: true, parallelKey: true, pick: "native", override: "parallel" }).resolves, "unavailable: no native search for pi behind a gateway", "no native search: unavailable, never Parallel");
  assert.equal(named("web_fetch", "parallel").resolves, "parallel", "Parallel set server-wide: no ceiling");
  // Named with no Parallel key: the ceiling still holds, never "no key" in its place.
  const keyless = (capability, pick, extra = {}) => explainCapability(capability, { ...base, harness: "pi", model: "anthropic/claude-sonnet-5-5", pick, override: "parallel", ...extra });
  assert.deepEqual(keyless("web_fetch", "kernel"), { resolves: "kernel", why: "the server's setting, kernel, is a ceiling over this agent's pick of parallel; the guarded direct fetch, picked in settings" }, "no Parallel key under kernel: the guarded direct fetch");
  assert.equal(keyless("web_search", "native").resolves, "native", "no Parallel key under native: native search");
  assert.equal(keyless("web_search", "off").resolves, SEARCH_OFF, "no Parallel key under off: off");
  const noKey = { AGENT_MODEL: "anthropic/claude-sonnet-5-5" };
  const fetchByName = { tools: ["web_fetch"], overrides: { web_fetch: { provider: "parallel" } } };
  assert.deepEqual(planeFor(noKey, fetchByName, { web_fetch: { provider: "kernel" } }), { web_fetch: "kernel" }, "its plane: the guarded direct fetch, never refused for a key");
  assert.deepEqual(claimPlane({ web_fetch: "parallel" }, noKey, fetchByName, { web_fetch: { provider: "kernel" } }), { web_fetch: "kernel" }, "kept on Parallel, its key gone since: its claim under the ceiling, never without a fetch");
  assert.deepEqual(claimPlane({ web_fetch: "unavailable: parallel picked, no PARALLEL_API_KEY" }, noKey, fetchByName, { web_fetch: { provider: "kernel" } }), { web_fetch: "kernel" }, "kept with no Parallel key: its claim under the ceiling");

  const parallel = { tools: ["web_search", "web_fetch"], overrides: { web_search: { provider: "parallel" }, web_fetch: { provider: "parallel" } } };
  const ceilings = { web_fetch: { provider: "kernel" }, web_search: { provider: "native" } };
  assert.deepEqual(planeFor(env, parallel, ceilings), { web_search: "native", web_fetch: "kernel", model: "anthropic/claude-sonnet-5-5" }, "the run's plane: nothing to Parallel");
  assert.deepEqual(claimPlane({ web_search: "parallel", web_fetch: "parallel" }, env, parallel, ceilings), { web_search: "native", web_fetch: "kernel", model: "anthropic/claude-sonnet-5-5" }, "a run kept on Parallel by name: its claim under the setting");
  const auto = { tools: ["web_search"], overrides: { web_search: { provider: "auto" } } };
  assert.deepEqual(claimPlane({ web_search: "parallel" }, env, auto, { web_search: { provider: "native" } }), { web_search: "native", model: "anthropic/claude-sonnet-5-5" }, "kept on Parallel from auto: the same");
});

test("the server's off for web_search is absolute: an agent's pick of keyless Firecrawl, keyless Exa, auto, Parallel or native by name is off, and a run kept on one follows it at its next claim; a server deny is the gate's, refusing every call whatever the agent picks", () => {
  for (const override of ["firecrawl-keyless", "exa-keyless", "auto", "parallel", "native"]) {
    const said = explainCapability("web_search", { ...base, harness: "pi", parallelKey: true, pick: "off", override, model: "anthropic/claude-sonnet-5-5" });
    assert.deepEqual(said, { resolves: SEARCH_OFF, why: `the server's setting, off, is a ceiling over this agent's pick of ${override}; turned off in settings` }, override);
  }
  const env = { AGENT_MODEL: "anthropic/claude-sonnet-5-5", PARALLEL_API_KEY: "not-a-secret" };
  const off = { web_search: { provider: "off" } };
  for (const [kept, pick] of [["firecrawl-keyless", "auto"], ["exa-keyless", "auto"], ["native", "auto"], ["native", "native"], ["parallel", "parallel"]]) {
    assert.deepEqual(claimPlane({ web_search: kept }, env, { tools: ["web_search"], overrides: { web_search: { provider: pick } } }, off), { web_search: SEARCH_OFF }, `kept on ${kept} from ${pick}: off at its next claim`);
  }
  assert.equal(explainCapability("web_search", { ...base, harness: "pi", pick: "native", override: "native", model: "anthropic/claude-sonnet-5-5" }).resolves, "native", "under native, native by name is the ceiling's own");
  assert.deepEqual(explainCapability("web_search", { ...base, harness: "pi", gateway: true, pick: "off", override: "native" }), { resolves: SEARCH_OFF, why: "the server's setting, off, is a ceiling over this agent's pick of native; turned off in settings" }, "native by name where the harness has none: off, never unavailable");
  assert.equal(explainCapability("web_search", { ...base, harness: "pi", pick: "off", override: "firecrawl-keyless", permission: "deny" }).resolves, DENIED, "a deny: the gate refuses each call");
});

test("auto's order for both web tools is one table, DEFAULT_WEB_ORDER: the run's keyed Firecrawl, keyless Firecrawl, Parallel, then keyless Exa or the guarded direct fetch; a Firecrawl-first run is still handed the Parallel key; the why names the Parallel key where the server holds it", () => {
  assert.deepEqual(DEFAULT_WEB_ORDER, { web_search: ["firecrawl", "firecrawl-keyless", "parallel", "exa-keyless"], web_fetch: ["firecrawl", "firecrawl-keyless", "parallel", "direct"] });
  assert.deepEqual([searchChainOf("firecrawl"), fetchChainOf("firecrawl")], [DEFAULT_WEB_ORDER.web_search, DEFAULT_WEB_ORDER.web_fetch], "auto's resolution runs the table");
  assert.equal(handsParallel({ web_search: "firecrawl" }), true, "Parallel is in auto's search order: its key is handed");
  assert.equal(handsParallel({ web_fetch: "firecrawl" }), true, "and in auto's fetch order");
  assert.equal(handsParallel({ web_search: "firecrawl-keyless", web_fetch: "firecrawl-keyless" }), false, "an explicit keyless pick has no Parallel in its order");
  assert.equal(handsParallel({ web_search: "parallel" }), true, "Parallel picked, as before");
  const keyed = { ...base, parallelKey: true, parallelKeyFrom: "server", harness: "pi", facts: builtinFacts("pi") };
  assert.deepEqual(explainCapability("web_fetch", keyed), { resolves: "firecrawl", why: autoFetch("server") }, "auto fetch on a keyed server: Firecrawl first, Parallel's extract behind it, the direct fetch last");
  assert.equal(explainCapability("web_fetch", { ...keyed, parallelKeyFrom: "saved" }).why, autoFetch("saved"));
  assert.deepEqual(explainCapability("web_fetch", { ...base, harness: "pi", facts: builtinFacts("pi") }), { resolves: "firecrawl", why: autoFetch() }, "no Parallel key: no Parallel in the words");
  assert.deepEqual(explainCapability("web_fetch", { ...base, harness: "pi", facts: builtinFacts("pi"), pick: "firecrawl-keyless" }), { resolves: "firecrawl-keyless", why: `keyless Firecrawl, picked in settings: ${FIRECRAWL_FETCH}` }, "an explicit keyless pick keeps its chain and words");
  assert.deepEqual(explainCapability("web_fetch", { ...keyed, pick: "kernel" }), { resolves: "kernel", why: "the guarded direct fetch, picked in settings" }, "a pick of the direct fetch is still the direct fetch");
  for (const capability of ["web_search", "web_fetch"]) for (const parallelKey of [true, false]) {
    const input = { ...keyed, parallelKey };
    assert.deepEqual(autoWeb(capability, input), explainCapability(capability, input), `${capability} auto${parallelKey ? " with" : " without"} the key: capabilities read the one order`);
  }
});

test("the web tools' chains are the one table of what each resolution runs: the resolutions with a chain are the ones TypeSafe's key and Jev's why go with, for every resolution and every pick", () => {
  const resolutions = ["native", "kernel", "firecrawl", "firecrawl-keyless", "exa-keyless", "parallel", "browserbase", NO_PARALLEL_KEY, SEARCH_OFF, DENIED, NATIVE_ASKS, "unavailable: no native search for codex"];
  assert.deepEqual(resolutions.filter((resolved) => searchChainOf(resolved).length), ["native", "firecrawl", "firecrawl-keyless", "exa-keyless", "parallel"], "web_search runs these, each with its chain");
  const fetchRuns = ["kernel", "firecrawl", "firecrawl-keyless", "parallel"];
  for (const resolved of resolutions) {
    assert.equal(handsJevWeb({ web_search: resolved }, {}, "pi"), searchChainOf(resolved).length > 0, `web_search ${resolved} on pi: TypeSafe's key goes where the search has a chain`);
    assert.equal(handsJevWeb({ web_fetch: resolved }, {}, "pi"), fetchRuns.includes(resolved), `web_fetch ${resolved}: TypeSafe's key goes where the fetch runs`);
    assert.equal(fetchChainOf(resolved).at(-1), "direct", `web_fetch ${resolved}: the guarded direct fetch is last in every chain`);
  }
  assert.deepEqual(fetchRuns.map((resolved) => fetchChainOf(resolved)), [["direct"], ["firecrawl", "firecrawl-keyless", "parallel", "direct"], ["firecrawl-keyless", "direct"], ["parallel", "direct"]]);
  assert.equal(handsJevWeb({ web_search: "native" }, {}, "codex"), false, "a harness's own search inside its CLI is not the run's Web, chain or not");
  for (const harness of ["pi", "codex"]) for (const parallelKey of [true, false]) for (const permission of ["allow", "ask", "deny"]) {
    const on = { ...base, harness, facts: builtinFacts(harness), parallelKey, permission, jevWhy: "J", jevFetchWhy: "F" };
    for (const pick of PROVIDERS.web_search) {
      const said = explainCapability("web_search", { ...on, pick });
      const ours = searchChainOf(said.resolves).length > 0 && !(said.resolves === "native" && on.facts.webSearch);
      assert.equal(said.why.endsWith("; J"), ours, `${harness} web_search ${pick} (${said.resolves}): Jev's why where the run's Web searches`);
    }
    for (const pick of PROVIDERS.web_fetch) {
      const said = explainCapability("web_fetch", { ...on, pick });
      assert.equal(said.why.endsWith("; F"), fetchRuns.includes(said.resolves), `${harness} web_fetch ${pick} (${said.resolves}): Jev's why where the run's Web fetches`);
    }
  }
});

test("capabilities say why each web tool resolves as it does on each harness, one plain sentence beside resolves, from the resolver's own reasons: a native search as an explicit pick, the gateway or cap that leaves none, the Parallel key and where it is from, keyless Firecrawl and what web_fetch sends it, a pick, off", async (t) => {
  // The web tools; the browser's words are browser-pick.test.mjs'.
  const why = (env, settings = {}) => Object.fromEntries(toolsView(env, settings).filter((tool) => tool.resolves && tool.name !== "browser").map((tool) => [tool.name, tool.why]));
  const each = (text) => ({ pi: text, "claude-agent": text, codex: text, opencode: text });
  const direct = { AGENT_MODEL: "anthropic/claude-sonnet-5-5" };
  const gateway = { ...direct, AGENT_MODEL_BASE_URL: "https://gateway.example/v1" };
  const claudeKeyless = `${autoSearch()}; Claude's own search is an explicit pick`;
  // On a gateway with no TypeSafe key, Jev ranks a search the run's own Web serves through the gateway, on the run's own key.
  const jevGateway = "; Jev (jev-1.14.0) ranks results against the objective, or the query when none is given; each search sends that and each result's URL, title, snippet and published date to TypeSafe through the model gateway, billed per request on the run's own model key; a run with no model key of its own gets its results unranked";
  const fetchKeyless = autoFetch();
  assert.deepEqual(why(direct), { web_fetch: each(fetchKeyless), web_search: { pi: `${autoSearch()}; Anthropic's hosted search is an explicit pick`, "claude-agent": claudeKeyless, codex: `${autoSearch()}; Codex's own search is an explicit pick`, opencode: `OpenCode's model requests carry no provider-hosted tool; ${autoSearch()}` } });
  assert.deepEqual(why({ AGENT_MODEL: "openai/gpt-6.1-sol" }).web_search.pi, `${autoSearch()}; OpenAI's hosted search is an explicit pick`);
  assert.deepEqual(why({ AGENT_MODEL: "openai/gpt-6.1-sol" }, { web_search: { provider: "native" } }).web_search.pi, "OpenAI's hosted search, for openai/gpt-6.1-sol", "native picked: the hosted search, for its model");
  assert.deepEqual(why({ ...gateway, PARALLEL_API_KEY: "not-a-secret" }).web_search, { pi: `behind a gateway pi has no hosted search; ${autoSearch("server")}${jevGateway}`, "claude-agent": `${autoSearch("server")}; Claude's own search is an explicit pick${jevGateway}`, codex: `behind a gateway Codex has no own search; ${autoSearch("server")}${jevGateway}`, opencode: `OpenCode's model requests carry no provider-hosted tool; ${autoSearch("server")}${jevGateway}` });
  assert.deepEqual(why(gateway).web_search, { pi: `behind a gateway pi has no hosted search; ${autoSearch()}${jevGateway}`, "claude-agent": `${claudeKeyless}${jevGateway}`, codex: `behind a gateway Codex has no own search; ${autoSearch()}${jevGateway}`, opencode: `OpenCode's model requests carry no provider-hosted tool; ${autoSearch()}${jevGateway}` });
  assert.deepEqual(why({ AGENT_MODEL: "google/gemini-2.5-pro" }).web_search.pi, `google/gemini-2.5-pro has no hosted search here; ${autoSearch()}`);
  assert.deepEqual(why({}).web_search.pi, `no model is named, so there is no hosted search; ${autoSearch()}`);
  assert.deepEqual(why(gateway, { web_search: { provider: "native" } }).web_search, { pi: "no native search for pi behind a gateway", "claude-agent": "Claude's own search", codex: "no native search for codex behind a gateway", opencode: "no native search for opencode, whose model requests carry no provider-hosted tool" }, "native picked with none: the unavailable text's reason");
  assert.deepEqual(why(direct, { web_search: { provider: "off" } }).web_search, each("turned off in settings"));
  assert.deepEqual(why(direct, { web_search: { provider: "exa-keyless" } }).web_search, each("keyless Exa, picked in settings: Exa's free search, no key"));
  assert.deepEqual(why(direct, { web_search: { provider: "parallel" }, web_fetch: { provider: "parallel" } }), { web_fetch: each("Parallel is picked, and it needs a Parallel key: save one in Settings → API Keys (or set PARALLEL_API_KEY where the server starts)"), web_search: each("Parallel is picked, and it needs a Parallel key: save one in Settings → API Keys (or set PARALLEL_API_KEY where the server starts)") });
  assert.deepEqual(why({ ...direct, PARALLEL_API_KEY: "not-a-secret" }, { web_fetch: { provider: "parallel" } }).web_fetch, each("Parallel, picked in settings: your Parallel key (server)"));
  // Through the API, a key saved on Tool keys is said as saved, and the document holds the field its schema names.
  withEnv(t, { ...gateway, AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") }, ["PARALLEL_API_KEY"]);
  const { api } = await serve(t);
  assert.equal((await api("PUT", "/settings/tool-keys/parallel", { values: { PARALLEL_API_KEY: CANARY } })).status, 204);
  const doc = (await api("GET", "/openapi.json")).body;
  const caps = (await api("GET", "/capabilities")).body;
  assert.deepEqual(schemaProblems(doc, doc.paths["/capabilities"].get.responses["200"].content["application/json"].schema, caps), [], "capabilities meet their schema");
  const search = caps.tools.find((tool) => tool.name === "web_search");
  assert.deepEqual([search.resolves, search.why], [{ pi: "firecrawl", "claude-agent": "firecrawl", codex: "firecrawl", opencode: "firecrawl" }, { pi: `behind a gateway pi has no hosted search; ${autoSearch("saved")}${jevGateway}`, "claude-agent": `${autoSearch("saved")}; Claude's own search is an explicit pick${jevGateway}`, codex: `behind a gateway Codex has no own search; ${autoSearch("saved")}${jevGateway}`, opencode: `OpenCode's model requests carry no provider-hosted tool; ${autoSearch("saved")}${jevGateway}` }]);
  assert.equal(caps.tools.filter((tool) => tool.why).length, 3, "web_search, web_fetch and browser, where resolves is");
});

// QA: the browser runs only on the runner, which the server refused at the save and never said beforehand, so the
// console's Tools step could not say it. Capabilities mark each runner-only tool, as they mark each sandbox-only one.
test("capabilities mark the runner-only tools runner_only (the browser, and only it), each one the save refuses in a sandbox place", () => {
  const view = toolsView({});
  assert.deepEqual(view.filter((tool) => tool.runner_only).map((tool) => tool.name), ["browser"], "the browser alone is runner-only");
  assert.deepEqual(view.filter((tool) => tool.runner_only === true).map((tool) => tool.name), Object.entries(TOOLS).filter(([, entry]) => entry.runnerOnly).map(([name]) => name), "every tool the table marks runnerOnly, and no other");
  assert.equal(view.find((tool) => tool.name === "bash").runner_only, undefined, "a sandbox-only tool is not runner-only");
});

test("with no box on the server, a sandbox-only tool reads unavailable for that reason, and each web tool keeps its resolves and its why beside it", () => {
  const noBox = "no box is set up on this server: docker is unavailable (not enabled on this server)";
  const each = (text) => ({ pi: text, "claude-agent": text, codex: text, opencode: text });
  const boxless = toolsView({}, {}, noBox);
  const bash = boxless.find((tool) => tool.name === "bash");
  assert.deepEqual([bash.available, bash.reason, bash.sandbox_only], [false, noBox, true], "a sandbox-only tool no box can run is unavailable, with the box's reason");
  assert.deepEqual(boxless.filter((tool) => tool.reason === noBox).map((tool) => tool.name), ["bash", "bash_background", "bash_output", "bash_input", "bash_signal", "bash_list"], "only the sandbox-only tools: bash and the background tools");
  const keyless = autoSearch();
  assert.deepEqual(boxless.filter((tool) => tool.resolves && tool.name !== "browser").map((tool) => [tool.name, tool.available, tool.resolves, tool.why]), [
    ["web_fetch", true, each("firecrawl"), each(autoFetch())],
    ["web_search", true, { pi: "firecrawl", "claude-agent": "firecrawl", codex: "firecrawl", opencode: "firecrawl" }, { pi: `no model is named, so there is no hosted search; ${keyless}`, "claude-agent": `${keyless}; Claude's own search is an explicit pick`, codex: `${keyless}; Codex's own search is an explicit pick`, opencode: `OpenCode's model requests carry no provider-hosted tool; ${keyless}` }],
  ], "no box takes a web tool away, or the words for how it resolves");
  assert.equal(toolsView({}).find((tool) => tool.name === "bash").available, true, "where a box can run it, bash is available");
});

test("a run's plane: each web tool its revision names, resolved in the server's environment, with the model a picked native search asks", () => {
  const env = { AGENT_MODEL: "anthropic/claude-sonnet-5-5", PARALLEL_API_KEY: "not-a-secret" };
  assert.deepEqual(planeFor(env, { tools: ["read", "web_search", "web_fetch"] }, {}), { web_search: "firecrawl", web_fetch: "firecrawl" }, "pi on auto: Firecrawl first for both (the server's Parallel key behind keyless Firecrawl), no hosted search, so no model beside it");
  assert.deepEqual(planeFor(env, { tools: ["read", "web_search", "web_fetch"] }, { web_search: { provider: "native" } }), { web_search: "native", web_fetch: "firecrawl", model: "anthropic/claude-sonnet-5-5" });
  assert.deepEqual(planeFor(env, { tools: ["web_search"], model: "openai/gpt-6.1-sol" }, { web_search: { provider: "native" } }), { web_search: "native", model: "openai/gpt-6.1-sol" }, "the revision's model over the default");
  assert.deepEqual(planeFor(env, { harness: "codex", tools: ["web_search", "web_fetch"] }, { web_fetch: { provider: "parallel" } }), { web_search: "firecrawl", web_fetch: "parallel" }, "codex on auto: Firecrawl first, never Codex's own search; Parallel picked for fetch");
  assert.deepEqual(planeFor(env, { harness: "codex", tools: ["web_search", "web_fetch"] }, { web_search: { provider: "native" }, web_fetch: { provider: "parallel" } }), { web_search: "native", web_fetch: "parallel" });
  assert.deepEqual(planeFor(env, { harness: "codex", tools: ["web_search"] }, {}, { capped: true }), { web_search: "firecrawl" }, "a capped codex run searches through auto's Firecrawl-led order");
  assert.deepEqual(planeFor(env, { harness: "claude-agent", tools: ["web_search"] }, {}, { capped: true }), { web_search: "firecrawl" }, "a capped claude-agent run searches through auto's Firecrawl-led order, never Claude's own");
  assert.deepEqual(planeFor({ AGENT_MODEL: env.AGENT_MODEL }, { harness: "claude-agent", tools: ["web_search"] }, {}, { capped: true }), { web_search: "firecrawl" }, "with no Parallel key, the same order");
  assert.deepEqual(planeFor(env, { harness: "claude-agent", tools: ["web_search"] }, {}), { web_search: "firecrawl" }, "claude-agent on auto: Firecrawl first, Claude's own search an explicit pick");
  assert.deepEqual(planeFor(env, { harness: "claude-agent", tools: ["web_search"], overrides: { web_search: { provider: "native" } } }, {}), { web_search: "native", model: "anthropic/claude-sonnet-5-5" }, "picked: Claude's own for its agent, and the model a learned workflow's call node searches on");
  assert.deepEqual(planeFor(env, { tools: ["web_search"], overrides: { web_search: { provider: "exa-keyless" } } }, { web_search: { provider: "parallel" } }), { web_search: "exa-keyless" });
  assert.deepEqual(planeFor({}, { tools: ["read"] }, {}), {}, "no web tool, nothing to say");
  // A workflow's nodes may each run on another tier's model: its search never asks one model's provider natively.
  assert.deepEqual(planeFor(env, { tools: ["web_search"], workflow: true }, {}), { web_search: "firecrawl" }, "a workflow searches through auto's Firecrawl-led order, never on the default model a fast node may not use");
  assert.deepEqual(planeFor({ AGENT_MODEL: env.AGENT_MODEL }, { tools: ["web_search"], workflow: true }, {}), { web_search: "firecrawl" }, "and the same with no Parallel key");
  assert.deepEqual(planeFor(env, { tools: ["web_search"], workflow: true }, { web_search: { provider: "parallel" } }), { web_search: "parallel" }, "Parallel picked: as for any run");
  assert.deepEqual(planeFor(env, { tools: ["web_search"], workflow: true }, { web_search: { provider: "native" } }), { web_search: "unavailable: no native search for a model with none named" }, "native only: refused, never one node's model");
});

// A model key alone (no AGENT_MODEL) gives the host its default model (model.ts hostModel): a run that names none runs on
// it, so its search resolves on it too. Native search, picked, asks that model's provider; auto is agentrun's own search.
test("with only a model key, a run that names no model searches on the key's default model: native asks its provider, auto is Firecrawl first", () => {
  const anthropic = { ANTHROPIC_API_KEY: "not-a-secret" };
  const openai = { OPENAI_API_KEY: "not-a-secret" };
  assert.deepEqual(planeFor(anthropic, { tools: ["web_search"] }, { web_search: { provider: "native" } }), { web_search: "native", model: "anthropic/claude-sonnet-5-5" });
  assert.deepEqual(planeFor(openai, { tools: ["web_search"] }, {}), { web_search: "firecrawl" }, "auto: Firecrawl first, not the hosted search on the key's default");
  assert.deepEqual(planeFor(openai, { tools: ["web_search"] }, { web_search: { provider: "native" } }), { web_search: "native", model: "openai/gpt-6.1-terra" }, "native: on the key's default");
  assert.deepEqual(planeFor(openai, { tools: ["web_search"], model: "anthropic/claude-sonnet-5-5" }, { web_search: { provider: "native" } }), { web_search: "native", model: "anthropic/claude-sonnet-5-5" }, "the revision's model over the key's default");
  // What capabilities and the tool catalog show: per harness, on that harness's default.
  assert.equal(explainsView(openai, {}).web_search.resolves.pi, "firecrawl");
  assert.equal(explainsView(openai, { web_search: { provider: "native" } }).web_search.resolves.pi, "native");
  assert.equal(explainsView(anthropic, { web_search: { provider: "native" } }).web_search.resolves.pi, "native");
});

test("a pi agent that names no model and picks native search runs on a server whose only model is a saved key", { timeout: 60_000 }, async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") }, ["AGENT_MODEL", "AGENT_MODEL_BASE_URL", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY"]);
  const { api } = await serve(t);
  // OpenAI's key: a save does not check it with its provider (key-check.ts' NOT_CHECKED), so this reaches no network.
  assert.equal((await api("PUT", "/settings/tool-keys/openai", { values: { OPENAI_API_KEY: `not-a-secret-${"search"}` } })).status, 204);
  const made = await api("POST", "/agents", agent("key-searcher", { tools: ["web_search"], tool_settings: { web_search: { provider: "native" } } }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual(made.body.warnings ?? [], [], "no warning: its search has a model to ask");
  const run = await api("POST", "/agents/key-searcher/runs", { input: { content: "Search for the news." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
});

test("settings are checked before anything is kept: an unknown tool, a provider for a tool with no choice or not offered for it, and a permission not offered (tool-gate.test.mjs has the rest); the gate's names of the table are the table's", async () => {
  assert.deepEqual(settingsIssues({ web_search: { provider: "exa-keyless" }, web_fetch: {} }), []);
  assert.deepEqual(settingsIssues({ ask_person: { provider: "native" } }).map((i) => [i.field, i.reason]), [["ask_person.provider", "not_allowed"]]);
  assert.deepEqual(settingsIssues({ read_pages: {} }).map((i) => [i.field, i.reason]), [["read_pages", "not_allowed"]]);
  assert.deepEqual(settingsIssues({ web_fetch: { provider: "native" } }).map((i) => [i.field, i.reason, i.message]), [["web_fetch.provider", "not_an_option", "web_fetch.provider is one of auto, firecrawl-keyless, kernel, parallel"]]);
  assert.deepEqual(settingsIssues({ web_search: { permission: "deny" } }, "definition.tool_settings"), []);
  assert.deepEqual(settingsIssues({ web_search: { permission: "never" } }, "definition.tool_settings").map((i) => [i.field, i.reason, i.message]), [["definition.tool_settings.web_search.permission", "not_an_option", "definition.tool_settings.web_search.permission is one of allow, ask, deny"]]);
  // The background tools follow bash's setting (tool-gate.ts SHELL_FAMILY): none is a name of the table's settings.
  const { SHELL_FAMILY } = await import("../dist/tool-gate.js");
  const heldToAnother = (name) => Object.hasOwn(SHELL_FAMILY, name) && SHELL_FAMILY[name] !== name;
  assert.deepEqual(tableTools().sort(), [...Object.keys(TOOLS).filter((name) => !heldToAnother(name))].sort(), "tool-plane's names of the table are tools.ts's, but those held to bash's setting");
  assert.deepEqual(settingsIssues({ web_search: "parallel" }).map((i) => i.reason), ["wrong_type"]);
  assert.deepEqual(settingsIssues([]).map((i) => [i.field, i.reason]), [["body", "wrong_type"]]);
});

test("GET and PUT /v2/settings/tools: the defaults, a PUT that replaces them, kept as the store's tool-settings row across a restart; refusals by field; capabilities, the one catalog, and an agent's projection of it say what they resolve to at once", async (t) => {
  withEnv(t, { AGENT_MODEL: "anthropic/claude-sonnet-5-5" }, ["PARALLEL_API_KEY", "AGENT_MODEL_BASE_URL"]);
  const first = await serve(t);
  const { api } = first;
  const doc = (await api("GET", "/openapi.json")).body;
  const meets = (path, method, value) => assert.deepEqual(schemaProblems(doc, doc.paths[path][method].responses["200"].content["application/json"].schema, value), [], `${method} ${path}: ${JSON.stringify(value)}`);
  const got = await api("GET", "/settings/tools");
  assert.deepEqual([got.status, got.body], [200, { web_search: { provider: "auto" }, web_fetch: { provider: "auto" }, browser: { provider: "auto" } }]);
  meets("/settings/tools", "get", got.body);
  const catalog = (await api("GET", "/capabilities")).body;
  meets("/capabilities", "get", catalog);
  assert.deepEqual(catalog.tools.filter((tool) => tool.providers && tool.name !== "browser").map((tool) => [tool.name, tool.providers, tool.provider, tool.default_provider, tool.resolves]), [
    ["web_fetch", ["auto", "firecrawl-keyless", "kernel", "parallel"], "auto", "auto", { pi: "firecrawl", "claude-agent": "firecrawl", codex: "firecrawl", opencode: "firecrawl" }],
    ["web_search", ["auto", "native", "firecrawl-keyless", "exa-keyless", "parallel", "off"], "auto", "auto", { pi: "firecrawl", "claude-agent": "firecrawl", codex: "firecrawl", opencode: "firecrawl" }],
  ]);

  for (const [body, fields] of [
    [{ ask_person: { provider: "native" } }, [["ask_person.provider", "not_allowed"]]],
    [{ web_search: { provider: "kernel" } }, [["web_search.provider", "not_an_option"]]],
    [{ web_fetch: { provider: "kernel", permission: "maybe" } }, [["web_fetch.permission", "not_an_option"]]],
  ]) {
    const refused = await api("PUT", "/settings/tools", body);
    assert.deepEqual([refused.status, refused.body.error.fields.map((f) => [f.field, f.reason])], [422, fields], JSON.stringify(body));
  }
  assert.deepEqual((await api("GET", "/settings/tools")).body, got.body, "a refused PUT keeps nothing");

  const put = await api("PUT", "/settings/tools", { web_search: { provider: "exa-keyless" } });
  assert.deepEqual([put.status, put.body], [200, { web_search: { provider: "exa-keyless" }, web_fetch: { provider: "auto" }, browser: { provider: "auto" } }]);
  meets("/settings/tools", "put", put.body);
  const tools = Object.fromEntries((await api("GET", "/capabilities")).body.tools.map((tool) => [tool.name, tool.resolves]));
  assert.deepEqual(tools.web_search, { pi: "exa-keyless", "claude-agent": "exa-keyless", codex: "exa-keyless", opencode: "exa-keyless" }, "recomputed with no restart");
  assert.deepEqual((await api("GET", "/capabilities")).body.tools.filter((tool) => tool.providers).map((tool) => [tool.provider, tool.default_provider]), [["auto", "auto"], ["exa-keyless", "auto"], ["auto", "auto"]], "the server's pick, and the built-in default");
  assert.equal(tools.read, undefined, "a tool with no provider choice resolves nothing");
  // Kept as the store's row (tool-plane.ts saveToolSettings), read as a runner opens the store beside the live server.
  const beside = await openSqliteStore({ file: join(first.data, STORE_FILE), role: "runner" });
  try {
    assert.deepEqual(await beside.settings.get(TOOL_SETTINGS_KEY), { web_search: { provider: "exa-keyless" } }, "the row holds the PUT as written");
  } finally {
    await beside.close();
  }

  // An agent's own settings: over the server's, kept in its revision and shown in its definition.
  // Granted out of the table's order: listed in capabilities' order.
  const made = await api("POST", "/agents", agent("searcher", { tools: ["web_fetch", "web_search", "read"], tool_settings: { web_search: { provider: "native" } } }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual(made.body.definition.tool_settings, { web_search: { provider: "native" } });
  const own = (await api("GET", "/agents/searcher")).body;
  meets("/agents/{agent_id}", "get", own);
  const allowed = (askable = true) => ({ permission: "allow", permission_from: "default", default_permission: "allow", permissions: askable ? ["allow", "ask", "deny"] : ["allow", "deny"] });
  assert.deepEqual(own.tools, [
    { name: "read", blurb: "Read files in the run's folder", ...allowed() },
    { name: "web_fetch", blurb: "Read a public web page", ...allowed(), provider: "auto", provider_from: "default", default_provider: "auto", resolved: "firecrawl" },
    { name: "web_search", blurb: "Search the web", ...allowed(), provider: "native", provider_from: "agent", default_provider: "exa-keyless", resolved: "native" },
  ], "capabilities' order; its own pick over the server's, which is its default");
  assert.equal((await api("GET", "/agents")).body.agents[0].tools, undefined, "the projection is the one agent's read alone");
  const coded = await api("POST", "/agents", agent("coder", { harness: "codex", tools: ["web_search"] }));
  assert.equal(coded.status, 201, JSON.stringify(coded.body));
  assert.deepEqual((await api("GET", "/agents/coder")).body.tools, [{ name: "web_search", blurb: "Search the web", ...allowed(), provider: "exa-keyless", provider_from: "server", default_provider: "exa-keyless", resolved: "exa-keyless" }], "the server's pick where the agent has none, on its harness");
  // Under a server ceiling the agent's own pick stays its pick (the editor reads `provider` as the agent's override),
  // `resolved` is what runs, and `ceiling` names the server's setting that capped it; with no ceiling there is none.
  const fetcher = await api("POST", "/agents", agent("fetcher", { tools: ["web_fetch"], tool_settings: { web_fetch: { provider: "firecrawl-keyless" } } }));
  assert.equal(fetcher.status, 201, JSON.stringify(fetcher.body));
  const fetchView = async () => (await api("GET", "/agents/fetcher")).body;
  assert.deepEqual((await fetchView()).tools, [{ name: "web_fetch", blurb: "Read a public web page", ...allowed(), provider: "firecrawl-keyless", provider_from: "agent", default_provider: "auto", resolved: "firecrawl-keyless" }], "no ceiling: no ceiling field");
  assert.equal((await api("PUT", "/settings/tools", { web_search: { provider: "exa-keyless" }, web_fetch: { provider: "kernel" } })).status, 200);
  const capped = await fetchView();
  meets("/agents/{agent_id}", "get", capped);
  assert.deepEqual(capped.tools, [{ name: "web_fetch", blurb: "Read a public web page", ...allowed(), provider: "firecrawl-keyless", provider_from: "agent", default_provider: "kernel", resolved: "kernel", ceiling: "kernel" }], "the server's kernel caps the agent's Firecrawl: it runs kernel, and says why");
  // The server denies web_fetch too: the deny is why nothing runs, so the view names no ceiling beside it.
  assert.equal((await api("PUT", "/settings/tools", { web_search: { provider: "exa-keyless" }, web_fetch: { provider: "kernel", permission: "deny" } })).status, 200);
  const denied = (await fetchView()).tools[0];
  assert.deepEqual([denied.resolved, denied.ceiling, denied.provider], ["unavailable: denied", undefined, "firecrawl-keyless"], "denied: resolved says so, and no ceiling");
  assert.equal((await api("PUT", "/settings/tools", { web_search: { provider: "exa-keyless" } })).status, 200);
  for (const [tool_settings, field, reason] of [[{ web_search: { permission: "maybe" } }, "definition.tool_settings.web_search.permission", "not_an_option"], [{ web_fetch: { provider: "exa-keyless" } }, "definition.tool_settings.web_fetch.provider", "not_an_option"], [{ ask_person: { provider: "native" } }, "definition.tool_settings.ask_person.provider", "not_allowed"]]) {
    const refused = await api("POST", "/agents", agent("refused", { tools: ["web_search"], tool_settings }));
    assert.deepEqual([refused.status, refused.body.error.fields.map((f) => [f.field, f.reason])], [422, [[field, reason]]], JSON.stringify(tool_settings));
  }

  // native picked server-wide on a server whose models go through a gateway: native only, and capabilities say so.
  process.env.AGENT_MODEL_BASE_URL = "https://gateway.example/v1";
  const gateway = await serve(t);
  assert.equal((await gateway.api("PUT", "/settings/tools", { web_search: { provider: "native" } })).status, 200);
  assert.deepEqual((await gateway.api("GET", "/capabilities")).body.tools.find((tool) => tool.name === "web_search").resolves, { pi: "unavailable: no native search for pi behind a gateway", "claude-agent": "native", codex: "unavailable: no native search for codex behind a gateway", opencode: "unavailable: no native search for opencode, whose model requests carry no provider-hosted tool" });
  assert.equal((await gateway.api("PUT", "/settings/tools", {})).status, 200);
  assert.deepEqual((await gateway.api("GET", "/capabilities")).body.tools.find((tool) => tool.name === "web_search").resolves, { pi: "firecrawl", "claude-agent": "firecrawl", codex: "firecrawl", opencode: "firecrawl" }, "auto is Firecrawl first, keyless where the run holds no key");
  delete process.env.AGENT_MODEL_BASE_URL;

  // Kept across a restart: the next server on the same data reads them.
  await first.close();
  const again = await serve(t, { data: first.data });
  assert.deepEqual((await again.api("GET", "/settings/tools")).body, { web_search: { provider: "exa-keyless" }, web_fetch: { provider: "auto" }, browser: { provider: "auto" } });
  assert.equal((await again.api("GET", "/capabilities")).body.tools.find((tool) => tool.name === "web_search").resolves.pi, "exa-keyless");
});

test("a kept plane at a later launch: as it was, but Parallel with its key gone is unavailable, never another provider", () => {
  const plane = { web_search: "native", web_fetch: "parallel", model: "anthropic/claude-sonnet-5-5" };
  assert.deepEqual(recheckPlane(plane, { PARALLEL_API_KEY: "not-a-secret" }), plane);
  assert.deepEqual(recheckPlane(plane, {}), { ...plane, web_fetch: "unavailable: parallel picked, no PARALLEL_API_KEY" });
});

test("a workflow's model node naming web_search, its revision listing no tools, resolves and runs: on auto, to auto's Firecrawl-led order, Parallel behind keyless Firecrawl where the server holds its key; with keyless Exa picked, to Exa; an empty setting is no setting", async (t) => {
  withEnv(t, { PARALLEL_API_KEY: "not-a-secret" }, ["AGENT_MODEL", "AGENT_MODEL_BASE_URL"]);
  const { api, data } = await serve(t);
  const flow = answerFlow();
  flow.root.steps[0].tools = ["web_search"];
  const made = await api("POST", "/agents", flowAgent("finder", flow, { tool_settings: { web_search: {} } }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual([made.body.definition.tools, made.body.definition.tool_settings], [[], undefined], "nothing listed; an empty setting is none");
  const planeOfRun = async (id) => launchOf(data, id)?.plane;
  const ran = async () => {
    const started = await api("POST", "/agents/finder/runs", { input: { question: "What is six times seven?" } });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    // Saved with the run, so it is there when the start answers; the run then keeps it.
    const pinned = await planeOfRun(started.body.run_id);
    await follow(api, started.body.run_id, ["completed"]);
    assert.deepEqual(await planeOfRun(started.body.run_id), pinned, "kept as it was saved before the launch");
    return pinned;
  };
  assert.deepEqual(await ran(), { web_search: "firecrawl" }, "the node's tool resolved: auto, with no model's native search, is Firecrawl first, Parallel on the server's key behind it");
  assert.equal((await api("PUT", "/settings/tools", { web_search: { provider: "exa-keyless" } })).status, 200);
  assert.deepEqual(await ran(), { web_search: "exa-keyless" }, "keyless Exa picked: keyless, the key held or not");
});

test("a run keeps the tools its first launch resolved through a PUT that sets no ceiling; a ceiling the server sets (web_fetch kernel) applies at its next claim, so its follow-up sends nothing more to Parallel", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const files = { parallel: join(dir, "parallel.jsonl"), web: join(dir, "dialled.txt") };
  withEnv(t, { PARALLEL_API_KEY: CANARY, AGENTRUN_TEST_FAUX_PARALLEL_CALLS: files.parallel, FAUX_WEB_LOG: files.web }, ["AGENT_MODEL", "AGENTRUN_TEST_FAUX_PARALLEL_EXTRACT"]);
  const fixture = (name) => new URL(`./fixtures/${name}`, import.meta.url).pathname;
  const { api } = await serve(t, { fauxWeb: fixture("faux-web.mjs"), fauxParallel: fixture("faux-parallel.mjs") });
  assert.equal((await api("POST", "/agents", agent("reader", { tools: ["web_fetch"] }))).status, 201);
  const via = (rows) => rows.filter((row) => row.kind === "tool_result").map((row) => /"via":"(\w+)"/.exec(row.tool_result_preview)?.[1]);
  const first = await api("POST", "/agents/reader/runs", { input: { content: `Fetch these pages with web_fetch: ${JSON.stringify(["http://public.example/"])}` } });
  assert.equal(first.status, 202, JSON.stringify(first.body));
  const asked = async () => (await readFile(files.parallel, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  assert.deepEqual(via((await follow(api, first.body.run_id, ["completed"])).rows), ["parallel"], "auto on the server's Parallel key: Parallel's extract");
  const followUp = async (count) => {
    assert.equal((await api("POST", `/runs/${first.body.run_id}/messages`, { content: "Fetch again." })).status, 202);
    let rows = [];
    for (let i = 0; via(rows).length < count; i++) {
      assert.ok(i < 300, `the follow-up's fetch, ${count}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
      rows = (await api("GET", `/runs/${first.body.run_id}/timeline`)).body.rows;
    }
    await follow(api, first.body.run_id, ["completed"]);
    return via(rows);
  };
  // A server pick that is no ceiling: the run opens again for a follow-up, its process launched anew on the plane it kept.
  assert.equal((await api("PUT", "/settings/tools", { web_fetch: { provider: "firecrawl-keyless" } })).status, 200);
  assert.deepEqual(await followUp(2), ["parallel", "parallel"], "its own web_fetch is still Parallel's, as its first launch resolved it");
  const sent = await asked();
  assert.ok(sent.length > 0 && sent.every((call) => call.path === "/v1/extract" && call.authorized), JSON.stringify(sent));
  // kernel is a ceiling over its auto: its next claim follows it.
  assert.equal((await api("PUT", "/settings/tools", { web_fetch: { provider: "kernel" } })).status, 200);
  assert.deepEqual(await followUp(3), ["parallel", "parallel", "direct"], "under the ceiling: the guarded direct fetch");
  const next = await api("POST", "/agents/reader/runs", { input: { content: `Fetch these pages with web_fetch: ${JSON.stringify(["http://public.example/"])}` } });
  assert.deepEqual(via((await follow(api, next.body.run_id, ["completed"])).rows), ["direct"], "the next run takes the new setting");
  assert.equal((await asked()).length, sent.length, "only the first run asked Parallel");
});

test("the run check resolves search as the run does: a workflow picking native search is refused before it starts, and so is a capped codex or claude-agent run picking it", async () => {
  const env = { AGENT_MODEL: "anthropic/claude-sonnet-5-5", ANTHROPIC_API_KEY: "not-a-secret" };
  const said = (blockers) => blockers.map((blocker) => blocker.message).join(" ");
  const flow = answerFlow();
  flow.root.steps[0].tools = ["web_search"];
  const native = { web_search: { provider: "native" } };
  assert.match(said(await blockersOf(env, { kind: "workflow", workflow: flow, toolSettings: native }, {})), /The tool web_search does not run here on pi: no native search for a model with none named\./, "a workflow's nodes may run on another tier: never the default model's native search");
  const codex = { kind: "agentic", harness: "codex", instructions: "Search the web.", tools: ["web_search"], toolSettings: native };
  assert.doesNotMatch(said(await blockersOf(env, codex, {})), /web_search/, "uncapped: Codex's own search");
  assert.match(said(await blockersOf(env, codex, {}, { capped: true })), /The tool web_search does not run here on codex: no native search for codex under a spend cap\./, "capped: refused, never a search that cannot run");
  const claude = { ...codex, harness: "claude-agent" };
  assert.doesNotMatch(said(await blockersOf(env, claude, {})), /web_search/, "uncapped: Claude's own search");
  assert.match(said(await blockersOf(env, claude, {}, { capped: true })), /The tool web_search does not run here on claude-agent: no native search for claude-agent under a spend cap: Claude's own search has per-use fees a spend cap cannot reserve yet/, "capped: refused, its fees never let past the cap");
  assert.doesNotMatch(said(await blockersOf(env, { ...claude, toolSettings: {} }, {}, { capped: true })), /web_search/, "capped on auto: keyless Exa, nothing to refuse");
});

test("on a model the route translates onto the harness's wire (an Ollama model on Messages), the harness's own search never runs: native is unavailable, auto goes to its Firecrawl-led order and says why, in the resolver, capabilities and the run check", async () => {
  const ollama = "ollama/qwen3:8b";
  const unavailable = "unavailable: no native search for claude-agent on a model the route translates";
  const search = (input) => explainCapability("web_search", { ...base, facts: builtinFacts("claude-agent"), harness: "claude-agent", model: ollama, ...input });
  assert.deepEqual(search({ pick: "native" }), { resolves: unavailable, why: "no native search for claude-agent on a model the route translates" }, "native picked: never Claude's own search");
  assert.deepEqual(search({ override: "native" }).resolves, unavailable, "native picked for the agent: the same");
  assert.deepEqual(search({}), { resolves: "firecrawl", why: `Claude's own search does not run on a model the route translates; ${autoSearch()}` }, "auto: Firecrawl first, never an explicit pick of a search that cannot run");
  assert.deepEqual(search({ parallelKey: true, parallelKeyFrom: "server" }), { resolves: "firecrawl", why: `Claude's own search does not run on a model the route translates; ${autoSearch("server")}` }, "auto with the server's Parallel key: behind keyless Firecrawl");
  assert.equal(search({ model: "anthropic/claude-sonnet-5-5", pick: "native" }).resolves, "native", "a model it asks itself: Claude's own search, as before");
  assert.equal(explainsView({}, { web_search: { provider: "native" } }, {}, ollama).web_search.resolves["claude-agent"], unavailable, "capabilities say so");
  const said = (blockers) => blockers.map((blocker) => blocker.message).join(" ");
  const claude = { kind: "agentic", harness: "claude-agent", model: ollama, instructions: "Search the web.", tools: ["web_search"], toolSettings: { web_search: { provider: "native" } } };
  assert.match(said(await blockersOf({}, claude, {})), /The tool web_search does not run here on claude-agent: no native search for claude-agent on a model the route translates\./, "the run check refuses it before it starts");
  assert.doesNotMatch(said(await blockersOf({}, { ...claude, toolSettings: {} }, {})), /web_search/, "on auto: keyless Firecrawl, nothing to refuse");
});

test("a run relaunched while a capability is set to deny is handed it denied; launched, it is handed the provider a held call would use, and the gate refuses each call", () => {
  const tooling = { harness: "pi", tools: ["web_fetch"] };
  const denied = { web_fetch: { permission: "deny" } };
  assert.equal(planeFor({}, tooling, denied, { run: true }).web_fetch, "firecrawl", "at its launch: a deny lifted mid-run is lifted at the next call");
  assert.equal(relaunchPlane({ web_fetch: "kernel" }, {}, tooling, denied).web_fetch, "unavailable: denied", "relaunched while denied: denied");
  assert.equal(relaunchPlane(undefined, {}, tooling, denied).web_fetch, "unavailable: denied", "a run made before its plane was kept: denied too");
  assert.equal(relaunchPlane({ web_fetch: "unavailable: denied" }, {}, tooling, {}).web_fetch, "firecrawl", "a deny lifted since is lifted");
  assert.equal(relaunchPlane({ web_fetch: "kernel" }, {}, tooling, denied, { first: true }).web_fetch, "firecrawl", "its first launch, from its start: as under ask, the gate refusing each call");
});
