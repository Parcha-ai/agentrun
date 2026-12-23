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
import { autoWeb, CAPABILITIES, claimPlane, DEFAULT_WEB_ORDER, DENIED, explainCapability, explainsView, fetchChainOf, FIRECRAWL_FETCH, handsJevWeb, NATIVE_ASKS, NO_PARALLEL_KEY, planeFor, PROVIDERS, recheckPlane, relaunchPlane, SEARCH_OFF, searchChainOf, settingsIssues, TOOL_SETTINGS_KEY } from "../dist/tool-plane.js";
import { builtinFacts, resolveOnBuiltin } from "./gate-support.mjs";
import { tableTools } from "../dist/tool-list.js";
import { openSqliteStore, STORE_FILE } from "../dist/store/sqlite/store.js";
import { CANARY } from "./fixtures/faux-parallel.mjs";
import { schemaProblems } from "./schema-support.mjs";
import { agent, answerFlow, flowAgent, follow, launchOf, scratch, serve, withEnv } from "./support.mjs";
import { blockersOf } from "../dist/runnable.js";

const base = { gateway: false, parallelKey: false };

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
  assert.deepEqual(PROVIDERS, { web_search: ["auto", "firecrawl", "firecrawl-keyless", "deepseek", "parallel", "exa-keyless", "native", "off"], web_fetch: ["auto", "firecrawl", "firecrawl-keyless", "deepseek", "parallel", "kernel"], browser: ["auto", "browserbase", "kernel", "chrome"] });
});

test("the resolver: the agent's pick over the server's; auto is agentrun's own search on every harness, keyless Firecrawl (keyless Exa behind it), a harness's own search or pi's hosted one an explicit pick; native is native only; web_fetch keyless Firecrawl; Parallel only with its key, never in its place", () => {
  const search = (input) => resolveOnBuiltin("web_search", { ...base, ...input });
  assert.equal(search({ harness: "claude-agent" }), "firecrawl-keyless", "on claude-agent auto skips Claude's own search: an explicit pick");
  assert.equal(search({ harness: "claude-agent", override: "native" }), "native", "Claude's own search, picked");
  assert.equal(search({ harness: "codex" }), "firecrawl-keyless", "codex on auto: Codex's own search an explicit pick");
  assert.equal(search({ harness: "codex", pick: "native" }), "native", "Codex's own search, picked");
  assert.equal(search({ harness: "codex", capped: true }), "firecrawl-keyless", "under a spend cap, Codex's search request has no input bound: keyless Firecrawl");
  assert.equal(search({ harness: "claude-agent", capped: true }), "firecrawl-keyless", "under a spend cap, Claude's own search has per-use fees the cap cannot reserve: keyless Firecrawl");
  assert.equal(search({ harness: "pi", model: "anthropic/claude-sonnet-5-5" }), "firecrawl-keyless", "pi on Anthropic, auto: its hosted search an explicit pick");
  assert.equal(search({ harness: "pi", model: "openai/gpt-6.1-sol" }), "firecrawl-keyless", "pi on OpenAI, auto: its hosted search an explicit pick");
  assert.equal(search({ harness: "pi", model: "anthropic/claude-sonnet-5-5", pick: "native" }), "native", "Anthropic's hosted search, picked");
  assert.equal(search({ harness: "pi", model: "google/gemini-2.5-pro" }), "firecrawl-keyless", "a provider with no hosted search here");
  assert.equal(search({ harness: "pi" }), "firecrawl-keyless", "no model named");
  assert.equal(search({ harness: "pi", model: "anthropic/claude-sonnet-5-5", gateway: true }), "firecrawl-keyless", "behind a gateway");
  assert.equal(search({ harness: "codex", gateway: true }), "firecrawl-keyless");
  // OpenCode has no search of its own (its model requests carry no provider-hosted tool), whatever its model: keyless Exa,
  // or on auto the server's Parallel key.
  assert.equal(search({ harness: "opencode", model: "openai/gpt-6.1-sol" }), "firecrawl-keyless", "OpenCode has no native search");
  assert.equal(search({ harness: "opencode", model: "openai/gpt-6.1-sol", pick: "native" }), "unavailable: no native search for opencode, whose model requests carry no provider-hosted tool");
  assert.equal(search({ harness: "opencode", model: "openai/gpt-6.1-sol", parallelKey: true }), "parallel", "auto takes the server's Parallel key where there is no native search");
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
  // native picked under a spend cap, which is all that keeps the native search off: a priced search on a key the server
  // holds (Firecrawl's, else Parallel's), each request held by the cap; with neither, unavailable, saying what it needs.
  // Never a keyless one.
  assert.equal(search({ harness: "codex", capped: true, override: "native" }), "unavailable: no native search for codex under a spend cap, and no priced search to use instead: it needs a Firecrawl key: save one in Settings → API Keys (or set FIRECRAWL_API_KEY where the server starts); or a Parallel key: save one in Settings → API Keys (or set PARALLEL_API_KEY where the server starts)");
  assert.equal(search({ harness: "claude-agent", capped: true, override: "native" }), "unavailable: no native search for claude-agent under a spend cap: Claude's own search has per-use fees a spend cap cannot reserve yet, and no priced search to use instead: it needs a Firecrawl key: save one in Settings → API Keys (or set FIRECRAWL_API_KEY where the server starts); or a Parallel key: save one in Settings → API Keys (or set PARALLEL_API_KEY where the server starts)");
  assert.equal(search({ harness: "codex", capped: true, override: "native", firecrawlKey: true }), "firecrawl");
  assert.equal(search({ harness: "claude-agent", capped: true, override: "native", parallelKey: true }), "parallel");
  assert.equal(search({ harness: "claude-agent", capped: true, override: "native", firecrawlKey: true, parallelKey: true }), "firecrawl", "DEFAULT_WEB_ORDER's order");
  assert.equal(search({ harness: "codex", capped: true, override: "off", firecrawlKey: true }), "unavailable: web_search is turned off in settings", "off sends none, cap or no cap");
  assert.equal(search({ harness: "codex", gateway: true, override: "native" }), "unavailable: no native search for codex behind a gateway");
  // off: nothing is searched, on any harness, whatever else is picked or held.
  for (const harness of ["pi", "claude-agent", "codex"]) assert.equal(search({ harness, pick: "off", parallelKey: true }), "unavailable: web_search is turned off in settings");
  assert.equal(search({ harness: "pi", override: "off", pick: "parallel", parallelKey: true }), "unavailable: web_search is turned off in settings", "the agent's off over the server's pick");
  assert.equal(search({ harness: "claude-agent", gateway: true, pick: "native" }), "native");
  assert.equal(search({ harness: "pi", model: "google/gemini-2.5-pro", pick: "auto" }), "firecrawl-keyless", "auto, said, is the default");
  for (const harness of ["pi", "claude-agent", "codex"]) {
    assert.equal(resolveOnBuiltin("web_fetch", { ...base, harness }), "firecrawl-keyless", harness);
    assert.equal(resolveOnBuiltin("web_fetch", { ...base, harness, override: "parallel", parallelKey: true }), "parallel", harness);
  }
});

test("auto where the server holds Parallel's key: the pick, then Parallel, on every harness; native picked is native only and a pick of exa-keyless is Exa; web_fetch is Parallel first, the guarded direct fetch behind it", () => {
  const search = (input) => resolveOnBuiltin("web_search", { ...base, parallelKey: true, ...input });
  assert.equal(search({ harness: "pi", model: "google/gemini-2.5-pro" }), "parallel", "a model with no hosted search");
  assert.equal(search({ harness: "pi" }), "parallel", "no model named");
  assert.equal(search({ harness: "pi", model: "anthropic/claude-sonnet-5-5", gateway: true }), "parallel", "pi behind a gateway");
  assert.equal(search({ harness: "codex", gateway: true }), "parallel", "codex behind a gateway");
  assert.equal(search({ harness: "codex", capped: true }), "parallel", "codex under a spend cap");
  assert.equal(search({ harness: "claude-agent", capped: true }), "parallel", "claude-agent under a spend cap: never Claude's own search");
  assert.equal(search({ harness: "pi", model: "google/gemini-2.5-pro", pick: "auto" }), "parallel", "auto, said");
  // A native search is never auto: the key is used on every harness. A native search is an explicit pick (native), which
  // stays native; under a cap, the agent's own pick searches on a priced provider the server holds a key for, and the
  // server's native, a ceiling, leaves it none.
  assert.equal(search({ harness: "claude-agent" }), "parallel", "claude-agent on auto: the key");
  assert.equal(search({ harness: "claude-agent", pick: "native" }), "native");
  assert.equal(search({ harness: "claude-agent", capped: true, pick: "native" }), "unavailable: no native search for claude-agent under a spend cap: Claude's own search has per-use fees a spend cap cannot reserve yet, and the server's setting, native, is a ceiling: no other search is used in its place", "the server's native under a cap: a ceiling, never Parallel past it");
  assert.equal(search({ harness: "claude-agent", capped: true, override: "native" }), "parallel", "the agent's own native under a cap, no ceiling: Parallel on the server's key, held by the cap");
  assert.equal(search({ harness: "codex" }), "parallel", "codex on auto: the key");
  assert.equal(search({ harness: "pi", model: "anthropic/claude-sonnet-5-5" }), "parallel", "pi on Anthropic, auto: the key");
  assert.equal(search({ harness: "pi", model: "openai/gpt-6.1-sol" }), "parallel", "pi on OpenAI, auto: the key");
  assert.equal(search({ harness: "codex", pick: "native" }), "native");
  assert.equal(search({ harness: "pi", model: "openai/gpt-6.1-sol", pick: "native" }), "native");
  // A pick is the pick: native only, keyless Exa keyless, off off.
  assert.equal(search({ harness: "pi", model: "google/gemini-2.5-pro", pick: "native" }), "unavailable: no native search for google/gemini-2.5-pro");
  assert.equal(search({ harness: "codex", gateway: true, override: "native" }), "unavailable: no native search for codex behind a gateway");
  assert.equal(search({ harness: "pi", model: "google/gemini-2.5-pro", pick: "exa-keyless" }), "exa-keyless");
  assert.equal(search({ harness: "codex", gateway: true, override: "exa-keyless", pick: "parallel" }), "exa-keyless", "the agent's exa-keyless over the server's parallel");
  assert.equal(search({ harness: "pi", pick: "off" }), "unavailable: web_search is turned off in settings");
  assert.equal(resolveOnBuiltin("web_fetch", { ...base, parallelKey: true, harness: "pi" }), "parallel", "web_fetch's auto with the server's Parallel key is Parallel first, the guarded direct fetch behind it");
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

const KEPT_TO_NATIVE = "and the server's setting, native, is a ceiling: no other search is used in its place";

test("under a spend cap, the server's native ceiling is never routed past: a run whose native search the cap keeps off has no web_search, saying why, whatever the agent picked and whatever keys the server holds; off sends none; the plane and the claim agree", () => {
  const claude = { ...base, facts: builtinFacts("claude-agent"), harness: "claude-agent", capped: true, firecrawlKey: true, parallelKey: true };
  const kept = `unavailable: no native search for claude-agent under a spend cap: Claude's own search has per-use fees a spend cap cannot reserve yet, ${KEPT_TO_NATIVE}`;
  for (const override of [undefined, "firecrawl-keyless", "exa-keyless", "auto", "parallel", "firecrawl", "native"]) {
    assert.equal(explainCapability("web_search", { ...claude, pick: "native", ...(override ? { override } : {}) }).resolves, kept, `${override ?? "no pick of its own"} under the native ceiling, both keys held: unavailable, never Firecrawl, Parallel or a keyless search`);
  }
  assert.match(explainCapability("web_search", { ...claude, pick: "native" }).why, /^under a spend cap Claude's own search is not offered, since a cap cannot reserve its per-use fees yet, and the server's setting, native, is a ceiling: no other search is used in its place$/);
  assert.equal(explainCapability("web_search", { ...claude, pick: "off", override: "native" }).resolves, "unavailable: web_search is turned off in settings", "the off ceiling sends none");
  assert.equal(explainCapability("web_search", { ...claude, capped: false, pick: "native" }).resolves, "native", "uncapped: the native search itself");

  const env = { AGENT_MODEL: "anthropic/claude-sonnet-5-5", ANTHROPIC_API_KEY: "not-a-secret", FIRECRAWL_API_KEY: "not-a-secret", PARALLEL_API_KEY: "not-a-secret" };
  const ceilings = { web_search: { provider: "native" } };
  const tooling = { tools: ["web_search"], harness: "claude-agent", overrides: { web_search: { provider: "exa-keyless" } } };
  assert.equal(planeFor(env, tooling, ceilings, { capped: true }).web_search, kept, "the run's plane: unavailable under the ceiling");
  assert.equal(planeFor(env, tooling, ceilings).web_search, "native", "uncapped: the native search");
  assert.equal(claimPlane({ web_search: "firecrawl" }, env, tooling, ceilings, { capped: true }).web_search, kept, "a run kept on Firecrawl before the ceiling was set: its claim under it sends nothing past it");
  assert.equal(claimPlane({ web_search: "exa-keyless" }, env, tooling, ceilings, { capped: true }).web_search, kept, "a run kept on keyless: its claim under the ceiling");
});

test("under a spend cap, an agent's own pick of native, under no ceiling, whose native search the cap keeps off searches on a priced provider the server holds a key for (Firecrawl, then Parallel), never a keyless one; with none, unavailable with a reason; the plane and the claim agree", () => {
  const claude = { ...base, facts: builtinFacts("claude-agent"), harness: "claude-agent", capped: true, override: "native" };
  for (const pick of [undefined, "auto", "parallel", "firecrawl-keyless"]) {
    const own = (extra) => explainCapability("web_search", { ...claude, ...(pick ? { pick } : {}), ...extra }).resolves;
    assert.equal(own({ firecrawlKey: true }), "firecrawl", `the server's ${pick ?? "default"}, Firecrawl's key held: its search`);
    assert.equal(own({ parallelKey: true }), "parallel", `the server's ${pick ?? "default"}, Parallel's key held: its search`);
    assert.equal(own({ firecrawlKey: true, parallelKey: true }), "firecrawl", "DEFAULT_WEB_ORDER's order");
    assert.match(own({}), /^unavailable: no native search for claude-agent under a spend cap: .*, and no priced search to use instead: it needs a Firecrawl key/, `the server's ${pick ?? "default"}, no priced provider: unavailable, never keyless`);
  }
  assert.match(explainCapability("web_search", { ...claude, firecrawlKey: true }).why, /^native picked; under a spend cap Claude's own search is not offered, since a cap cannot reserve its per-use fees yet, so it searches with Firecrawl's search on your Firecrawl key \(server\), each request at its list price, held by the cap$/);

  const env = { AGENT_MODEL: "anthropic/claude-sonnet-5-5", ANTHROPIC_API_KEY: "not-a-secret", FIRECRAWL_API_KEY: "not-a-secret" };
  const tooling = { tools: ["web_search"], harness: "claude-agent", overrides: { web_search: { provider: "native" } } };
  assert.equal(planeFor(env, tooling, {}, { capped: true }).web_search, "firecrawl", "the run's plane: Firecrawl on its key");
  assert.equal(planeFor(env, tooling, {}).web_search, "native", "uncapped: the native search");
  assert.equal(claimPlane({ web_search: "firecrawl" }, env, tooling, {}, { capped: true }).web_search, "firecrawl", "no ceiling: its claim keeps it");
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

test("auto's order for both web tools is one table, DEFAULT_WEB_ORDER: Firecrawl first where the server holds its key, then Parallel where it holds that key, keyless Firecrawl else; with a key, web_fetch's why names it with the guarded direct fetch behind it", () => {
  assert.deepEqual(DEFAULT_WEB_ORDER, { web_search: ["firecrawl", "parallel", "firecrawl-keyless"], web_fetch: ["firecrawl", "parallel", "firecrawl-keyless"] });
  const keyed = { ...base, parallelKey: true, parallelKeyFrom: "server", harness: "pi", facts: builtinFacts("pi") };
  assert.deepEqual(explainCapability("web_fetch", keyed), { resolves: "parallel", why: "Parallel's extract on your Parallel key (server), the guarded direct fetch behind it" }, "auto fetch on a keyed server: Parallel first, the direct fetch its fallback");
  assert.equal(explainCapability("web_fetch", { ...keyed, parallelKeyFrom: "saved" }).why, "Parallel's extract on your Parallel key (saved), the guarded direct fetch behind it");
  assert.deepEqual(explainCapability("web_fetch", { ...base, harness: "pi", facts: builtinFacts("pi") }), { resolves: "firecrawl-keyless", why: FIRECRAWL_FETCH }, "no key: keyless Firecrawl, as before");
  assert.deepEqual(explainCapability("web_fetch", { ...keyed, pick: "kernel" }), { resolves: "kernel", why: "the guarded direct fetch, picked in settings" }, "a pick of the direct fetch is still the direct fetch");
  // Firecrawl's key wins for both, Parallel's held or not; each why names the key and where it is from.
  const firecrawl = { ...keyed, firecrawlKey: true, firecrawlKeyFrom: "saved" };
  assert.equal(explainCapability("web_search", firecrawl).resolves, "firecrawl", "auto search: Firecrawl's key over Parallel's");
  assert.match(explainCapability("web_search", firecrawl).why, /Firecrawl's search on your Firecrawl key \(saved\)$/);
  assert.deepEqual(explainCapability("web_fetch", { ...firecrawl, firecrawlKeyFrom: "server" }).resolves, "firecrawl");
  assert.match(explainCapability("web_fetch", { ...firecrawl, firecrawlKeyFrom: "server" }).why, /^Firecrawl's scrape on your Firecrawl key \(server\), the guarded direct fetch behind it\. web_fetch sends each URL to Firecrawl/);
  assert.deepEqual(explainCapability("web_search", { ...firecrawl, parallelKey: false }).resolves, "firecrawl", "Firecrawl's key alone");
  assert.deepEqual(explainCapability("web_search", { ...firecrawl, pick: "parallel" }).resolves, "parallel", "a pick of Parallel keeps Parallel");
  for (const capability of ["web_search", "web_fetch"]) for (const parallelKey of [true, false]) for (const firecrawlKey of [true, false]) {
    const input = { ...keyed, parallelKey, firecrawlKey };
    assert.deepEqual(autoWeb(capability, input), explainCapability(capability, input), `${capability} auto, Parallel ${parallelKey}, Firecrawl ${firecrawlKey}: capabilities read the one order`);
    assert.equal(autoWeb(capability, input).resolves, firecrawlKey ? "firecrawl" : parallelKey ? "parallel" : "firecrawl-keyless", `${capability}: Firecrawl's key, else Parallel's, else keyless Firecrawl`);
  }
});

test("the web tools' chains are the one table of what each resolution runs: the resolutions with a chain are the ones TypeSafe's key and Jev's why go with, for every resolution and every pick", () => {
  const resolutions = ["native", "kernel", "firecrawl", "firecrawl-keyless", "exa-keyless", "deepseek", "parallel", "browserbase", NO_PARALLEL_KEY, SEARCH_OFF, DENIED, NATIVE_ASKS, "unavailable: no native search for codex"];
  assert.deepEqual(resolutions.filter((resolved) => searchChainOf(resolved).length), ["native", "firecrawl", "firecrawl-keyless", "exa-keyless", "deepseek", "parallel"], "web_search runs these, each with its chain");
  const fetchRuns = ["kernel", "firecrawl", "firecrawl-keyless", "deepseek", "parallel"];
  for (const resolved of resolutions) {
    assert.equal(handsJevWeb({ web_search: resolved }, {}, "pi"), searchChainOf(resolved).length > 0, `web_search ${resolved} on pi: TypeSafe's key goes where the search has a chain`);
    assert.equal(handsJevWeb({ web_fetch: resolved }, {}, "pi"), fetchRuns.includes(resolved), `web_fetch ${resolved}: TypeSafe's key goes where the fetch runs`);
    assert.equal(fetchChainOf(resolved).at(-1), "direct", `web_fetch ${resolved}: the guarded direct fetch is last in every chain`);
  }
  assert.deepEqual(fetchRuns.map((resolved) => fetchChainOf(resolved)), [["direct"], ["firecrawl", "direct"], ["firecrawl-keyless", "direct"], ["deepseek", "direct"], ["parallel", "direct"]]);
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
  const claudeKeyless = "Firecrawl's free keyless search, no key, keyless Exa behind it; Claude's own search is an explicit pick";
  // On a gateway with no TypeSafe key, Jev ranks a search the run's own Web serves through the gateway, on the run's own key.
  const jevGateway = "; Jev (jev-1.16.0) ranks results against the objective, or the query when none is given; each search sends that and each result's URL, title, snippet and published date to TypeSafe through the model gateway, billed per request on the run's own model key; a run with no model key of its own gets its results unranked";
  const fetchKeyless = "Firecrawl's free keyless fetch, no key, the guarded direct fetch behind it. web_fetch sends each URL to Firecrawl's keyless service (never a private or local one); choose kernel to fetch directly";
  assert.deepEqual(why(direct), { web_fetch: each(fetchKeyless), web_search: { pi: "Firecrawl's free keyless search, no key, keyless Exa behind it; Anthropic's hosted search is an explicit pick", "claude-agent": claudeKeyless, codex: "Firecrawl's free keyless search, no key, keyless Exa behind it; Codex's own search is an explicit pick", opencode: "OpenCode's model requests carry no provider-hosted tool; Firecrawl's free keyless search, no key, keyless Exa behind it" } });
  assert.deepEqual(why({ AGENT_MODEL: "openai/gpt-6.1-sol" }).web_search.pi, "Firecrawl's free keyless search, no key, keyless Exa behind it; OpenAI's hosted search is an explicit pick");
  assert.deepEqual(why({ AGENT_MODEL: "openai/gpt-6.1-sol" }, { web_search: { provider: "native" } }).web_search.pi, "OpenAI's hosted search, for openai/gpt-6.1-sol", "native picked: the hosted search, for its model");
  assert.deepEqual(why({ ...gateway, PARALLEL_API_KEY: "not-a-secret" }).web_search, { pi: `behind a gateway pi has no hosted search; your Parallel key (server)${jevGateway}`, "claude-agent": `your Parallel key (server)${jevGateway}`, codex: `behind a gateway Codex has no own search; your Parallel key (server)${jevGateway}`, opencode: `OpenCode's model requests carry no provider-hosted tool; your Parallel key (server)${jevGateway}` });
  assert.deepEqual(why(gateway).web_search, { pi: `behind a gateway pi has no hosted search; Firecrawl's free keyless search, no key, keyless Exa behind it${jevGateway}`, "claude-agent": `${claudeKeyless}${jevGateway}`, codex: `behind a gateway Codex has no own search; Firecrawl's free keyless search, no key, keyless Exa behind it${jevGateway}`, opencode: `OpenCode's model requests carry no provider-hosted tool; Firecrawl's free keyless search, no key, keyless Exa behind it${jevGateway}` });
  assert.deepEqual(why({ AGENT_MODEL: "google/gemini-2.5-pro" }).web_search.pi, "google/gemini-2.5-pro has no hosted search here; Firecrawl's free keyless search, no key, keyless Exa behind it");
  assert.deepEqual(why({}).web_search.pi, "no model is named, so there is no hosted search; Firecrawl's free keyless search, no key, keyless Exa behind it");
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
  assert.deepEqual([search.resolves, search.why], [{ pi: "parallel", "claude-agent": "parallel", codex: "parallel", opencode: "parallel" }, { pi: `behind a gateway pi has no hosted search; your Parallel key (saved)${jevGateway}`, "claude-agent": `your Parallel key (saved)${jevGateway}`, codex: `behind a gateway Codex has no own search; your Parallel key (saved)${jevGateway}`, opencode: `OpenCode's model requests carry no provider-hosted tool; your Parallel key (saved)${jevGateway}` }]);
  assert.equal(caps.tools.filter((tool) => tool.why).length, 3, "web_search, web_fetch and browser, where resolves is");
});

// The browser runs beside a sandbox (its files through the run's filed Workspace), so no tool is marked runner-only:
// capabilities carry no runner_only on any tool, and only the sandbox-only ones carry a place mark.
test("capabilities mark no tool runner_only: the browser is offered in a sandbox place as on the runner", () => {
  const view = toolsView({});
  assert.deepEqual(view.filter((tool) => "runner_only" in tool).map((tool) => tool.name), [], "no tool is runner-only");
  assert.ok(view.some((tool) => tool.name === "browser"), "the browser is listed");
  assert.deepEqual(Object.entries(TOOLS).filter(([, entry]) => "runnerOnly" in entry).map(([name]) => name), [], "the table marks none");
});

test("with no box on the server, a sandbox-only tool reads unavailable for that reason, and each web tool keeps its resolves and its why beside it", () => {
  const noBox = "no box is set up on this server: docker is unavailable (not enabled on this server)";
  const each = (text) => ({ pi: text, "claude-agent": text, codex: text, opencode: text });
  const boxless = toolsView({}, {}, noBox);
  const bash = boxless.find((tool) => tool.name === "bash");
  assert.deepEqual([bash.available, bash.reason, bash.sandbox_only], [false, noBox, true], "a sandbox-only tool no box can run is unavailable, with the box's reason");
  assert.deepEqual(boxless.filter((tool) => tool.reason === noBox).map((tool) => tool.name), ["bash", "bash_background", "bash_output", "bash_input", "bash_signal", "bash_list"], "only the sandbox-only tools: bash and the background tools");
  const keyless = "Firecrawl's free keyless search, no key, keyless Exa behind it";
  assert.deepEqual(boxless.filter((tool) => tool.resolves && tool.name !== "browser").map((tool) => [tool.name, tool.available, tool.resolves, tool.why]), [
    ["web_fetch", true, each("firecrawl-keyless"), each("Firecrawl's free keyless fetch, no key, the guarded direct fetch behind it. web_fetch sends each URL to Firecrawl's keyless service (never a private or local one); choose kernel to fetch directly")],
    ["web_search", true, { pi: "firecrawl-keyless", "claude-agent": "firecrawl-keyless", codex: "firecrawl-keyless", opencode: "firecrawl-keyless" }, { pi: `no model is named, so there is no hosted search; ${keyless}`, "claude-agent": `${keyless}; Claude's own search is an explicit pick`, codex: `${keyless}; Codex's own search is an explicit pick`, opencode: `OpenCode's model requests carry no provider-hosted tool; ${keyless}` }],
  ], "no box takes a web tool away, or the words for how it resolves");
  assert.equal(toolsView({}).find((tool) => tool.name === "bash").available, true, "where a box can run it, bash is available");
});

test("a run's plane: each web tool its revision names, resolved in the server's environment, with the model a picked native search asks", () => {
  const env = { AGENT_MODEL: "anthropic/claude-sonnet-5-5", PARALLEL_API_KEY: "not-a-secret" };
  assert.deepEqual(planeFor(env, { tools: ["read", "web_search", "web_fetch"] }, {}), { web_search: "parallel", web_fetch: "parallel" }, "pi on auto: the server's key for both, no hosted search, so no model beside it");
  assert.deepEqual(planeFor(env, { tools: ["read", "web_search", "web_fetch"] }, { web_search: { provider: "native" } }), { web_search: "native", web_fetch: "parallel", model: "anthropic/claude-sonnet-5-5" });
  assert.deepEqual(planeFor(env, { tools: ["web_search"], model: "openai/gpt-6.1-sol" }, { web_search: { provider: "native" } }), { web_search: "native", model: "openai/gpt-6.1-sol" }, "the revision's model over the default");
  assert.deepEqual(planeFor(env, { harness: "codex", tools: ["web_search", "web_fetch"] }, { web_fetch: { provider: "parallel" } }), { web_search: "parallel", web_fetch: "parallel" }, "codex on auto: the server's key, never Codex's own search");
  assert.deepEqual(planeFor(env, { harness: "codex", tools: ["web_search", "web_fetch"] }, { web_search: { provider: "native" }, web_fetch: { provider: "parallel" } }), { web_search: "native", web_fetch: "parallel" });
  assert.deepEqual(planeFor(env, { harness: "codex", tools: ["web_search"] }, {}, { capped: true }), { web_search: "parallel" }, "a capped codex run searches through Parallel on the server's key");
  assert.deepEqual(planeFor(env, { harness: "claude-agent", tools: ["web_search"] }, {}, { capped: true }), { web_search: "parallel" }, "a capped claude-agent run searches through Parallel, never Claude's own");
  assert.deepEqual(planeFor({ AGENT_MODEL: env.AGENT_MODEL }, { harness: "claude-agent", tools: ["web_search"] }, {}, { capped: true }), { web_search: "firecrawl-keyless" }, "with no key, keyless Firecrawl");
  assert.deepEqual(planeFor(env, { harness: "claude-agent", tools: ["web_search"] }, {}), { web_search: "parallel" }, "claude-agent on auto: the server's key, Claude's own search an explicit pick");
  assert.deepEqual(planeFor(env, { harness: "claude-agent", tools: ["web_search"], overrides: { web_search: { provider: "native" } } }, {}), { web_search: "native", model: "anthropic/claude-sonnet-5-5" }, "picked: Claude's own for its agent, and the model a learned workflow's call node searches on");
  assert.deepEqual(planeFor(env, { tools: ["web_search"], overrides: { web_search: { provider: "exa-keyless" } } }, { web_search: { provider: "parallel" } }), { web_search: "exa-keyless" });
  assert.deepEqual(planeFor({}, { tools: ["read"] }, {}), {}, "no web tool, nothing to say");
  // A workflow's nodes may each run on another tier's model: its search never asks one model's provider natively.
  assert.deepEqual(planeFor(env, { tools: ["web_search"], workflow: true }, {}), { web_search: "parallel" }, "a workflow searches through Parallel on the server's key, never on the default model a fast node may not use");
  assert.deepEqual(planeFor({ AGENT_MODEL: env.AGENT_MODEL }, { tools: ["web_search"], workflow: true }, {}), { web_search: "firecrawl-keyless" }, "and keyless with no key");
  assert.deepEqual(planeFor(env, { tools: ["web_search"], workflow: true }, { web_search: { provider: "parallel" } }), { web_search: "parallel" }, "Parallel picked: as for any run");
  assert.deepEqual(planeFor(env, { tools: ["web_search"], workflow: true }, { web_search: { provider: "native" } }), { web_search: "unavailable: no native search for a model with none named" }, "native only: refused, never one node's model");
});

// A model key alone (no AGENT_MODEL) gives the host its default model (model.ts hostModel): a run that names none runs on
// it, so its search resolves on it too. Native search, picked, asks that model's provider; auto is agentrun's own search.
test("with only a model key, a run that names no model searches on the key's default model: native asks its provider, auto is keyless Firecrawl", () => {
  const anthropic = { ANTHROPIC_API_KEY: "not-a-secret" };
  const openai = { OPENAI_API_KEY: "not-a-secret" };
  assert.deepEqual(planeFor(anthropic, { tools: ["web_search"] }, { web_search: { provider: "native" } }), { web_search: "native", model: "anthropic/claude-sonnet-5-5" });
  assert.deepEqual(planeFor(openai, { tools: ["web_search"] }, {}), { web_search: "firecrawl-keyless" }, "auto: keyless Firecrawl, not the hosted search on the key's default");
  assert.deepEqual(planeFor(openai, { tools: ["web_search"] }, { web_search: { provider: "native" } }), { web_search: "native", model: "openai/gpt-6.1-terra" }, "native: on the key's default");
  assert.deepEqual(planeFor(openai, { tools: ["web_search"], model: "anthropic/claude-sonnet-5-5" }, { web_search: { provider: "native" } }), { web_search: "native", model: "anthropic/claude-sonnet-5-5" }, "the revision's model over the key's default");
  // What capabilities and the tool catalog show: per harness, on that harness's default.
  assert.equal(explainsView(openai, {}).web_search.resolves.pi, "firecrawl-keyless");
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
  assert.deepEqual(settingsIssues({ web_fetch: { provider: "native" } }).map((i) => [i.field, i.reason, i.message]), [["web_fetch.provider", "not_an_option", "web_fetch.provider is one of auto, firecrawl, firecrawl-keyless, deepseek, parallel, kernel"]]);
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
    ["web_fetch", ["auto", "firecrawl", "firecrawl-keyless", "deepseek", "parallel", "kernel"], "auto", "auto", { pi: "firecrawl-keyless", "claude-agent": "firecrawl-keyless", codex: "firecrawl-keyless", opencode: "firecrawl-keyless" }],
    ["web_search", ["auto", "firecrawl", "firecrawl-keyless", "deepseek", "parallel", "exa-keyless", "native", "off"], "auto", "auto", { pi: "firecrawl-keyless", "claude-agent": "firecrawl-keyless", codex: "firecrawl-keyless", opencode: "firecrawl-keyless" }],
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
    { name: "web_fetch", blurb: "Read a public web page", ...allowed(), provider: "auto", provider_from: "default", default_provider: "auto", resolved: "firecrawl-keyless" },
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
  assert.deepEqual((await gateway.api("GET", "/capabilities")).body.tools.find((tool) => tool.name === "web_search").resolves, { pi: "firecrawl-keyless", "claude-agent": "firecrawl-keyless", codex: "firecrawl-keyless", opencode: "firecrawl-keyless" }, "auto falls back to keyless Firecrawl");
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

test("a kept plane on Firecrawl's key at a later launch: as it was with the key, unavailable without it (a blank key is none), never keyless Firecrawl or Parallel", () => {
  const plane = { web_search: "firecrawl", web_fetch: "firecrawl" };
  assert.deepEqual(recheckPlane(plane, { FIRECRAWL_API_KEY: "not-a-secret" }), plane);
  const gone = { web_search: "unavailable: firecrawl picked, no FIRECRAWL_API_KEY", web_fetch: "unavailable: firecrawl picked, no FIRECRAWL_API_KEY" };
  assert.deepEqual(recheckPlane(plane, { PARALLEL_API_KEY: "not-a-secret" }), gone);
  assert.deepEqual(recheckPlane(plane, { FIRECRAWL_API_KEY: "  " }), gone);
});

test("a workflow's model node naming web_search, its revision listing no tools, resolves and runs: on auto, to Parallel where the server holds its key; with keyless Exa picked, to Exa; an empty setting is no setting", async (t) => {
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
  assert.deepEqual(await ran(), { web_search: "parallel" }, "the node's tool resolved: auto, with no model's native search, is Parallel on the server's key");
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

test("the run check resolves search as the run does: a tool an agent names that its run would not have is left out, saying why, never refused, capped or not; a workflow's model nodes' tool is left out, and a call node's refuses its run, naming the node", async () => {
  const env = { AGENT_MODEL: "anthropic/claude-sonnet-5-5", ANTHROPIC_API_KEY: "not-a-secret" };
  /** What refuses a run: every blocker but a tool it starts without. */
  const refusing = (blockers) => blockers.filter((blocker) => !blocker.leftOut && /^definition\.(tools|workflow)/.test(blocker.field)).map((blocker) => blocker.message).join(" ");
  const leftOut = (blockers) => blockers.flatMap((blocker) => (blocker.leftOut ? [blocker.leftOut] : []));
  /** The blockers about a revision's tools (not its harness's or model's keys, which this host lacks for some). */
  const ofTools = async (...args) => (await blockersOf(...args)).filter((blocker) => /^definition\.(tools|workflow)/.test(blocker.field));
  const native = { web_search: { provider: "native" } };
  // A workflow whose model node alone takes web_search: left out, naming the node; the run starts.
  const flow = answerFlow();
  flow.root.steps[0].tools = ["web_search"];
  const modelOnly = await blockersOf(env, { kind: "workflow", workflow: flow, toolSettings: native }, {});
  assert.equal(refusing(modelOnly), "", "a model node's tool refuses nothing");
  assert.deepEqual(leftOut(modelOnly), [{ tool: "web_search", why: "web_search is a tool of this workflow's node answer, and this run has none: no native search for a model with none named" }], "a workflow's nodes may run on another tier: never the default model's native search");
  assert.match(modelOnly[0].message, /^The tool web_search does not run here on pi: no native search for a model with none named\. A run starts, and when node answer calls it, the call answers that it does not run here\.$/, "the save's warning says so");
  // A call node calling it: refused, naming the node and why, decided from the definition (whatever path a run takes).
  const calling = answerFlow();
  calling.schemas.Found = { type: "object" };
  calling.root.steps[0].tools = ["web_search"];
  calling.root.steps.unshift({ node: "call", label: "look", via: "tool", tool: "web_search", args: { query: "{question}" }, out: "Found", as: "found", deadline_s: 30 });
  const called = await blockersOf(env, { kind: "workflow", workflow: calling, toolSettings: native }, {});
  assert.deepEqual(leftOut(called), [], "a call node's tool is never left out: its result is the next node's input");
  assert.equal(refusing(called), "This workflow's call node look calls web_search, which does not run here on pi: no native search for a model with none named. A call's result is the next node's input, so the run does not start.");
  assert.equal(called[0].host, true, "a setting of this host fixes it: a warning at save, a 409 at a run");
  const codex = { kind: "agentic", harness: "codex", instructions: "Search the web.", tools: ["web_search"], toolSettings: native };
  const capOnly = /^web_search is one of this agent's tools, and this run has none: no native search for codex under a spend cap/;
  assert.deepEqual(await ofTools(env, codex, {}), [], "uncapped: Codex's own search");
  const cappedCodex = await ofTools(env, codex, {}, { capped: true });
  assert.equal(refusing(cappedCodex), "", "capped with no priced provider: never refused");
  assert.match(leftOut(cappedCodex)[0]?.why ?? "", capOnly, "left out, saying why");
  assert.match(cappedCodex[0].message, /A run starts without it\.$/, "the save's warning names the tool, why, and that a run starts without it");
  // A priced key and a native pick, capped: the priced search runs, and nothing is left out.
  for (const key of ["FIRECRAWL_API_KEY", "PARALLEL_API_KEY"]) assert.deepEqual(await ofTools({ ...env, [key]: "not-a-secret" }, codex, {}, { capped: true }), [], `capped with ${key}: its search, held by the cap, not left out`);
  // Denied and capped: its run starts and the gate refuses each call; it is not left out.
  for (const denied of [{ web_search: { permission: "deny" } }, { web_search: { provider: "native", permission: "deny" } }]) {
    assert.deepEqual(await ofTools(env, codex, denied, { capped: true }), [], `denied and capped (${JSON.stringify(denied)}): neither refused nor left out`);
    assert.deepEqual(await ofTools(env, { ...codex, toolSettings: { web_search: { provider: "native", permission: "deny" } } }, {}, { capped: true }), [], "denied by its own settings and capped: neither");
  }
  const claude = { ...codex, harness: "claude-agent" };
  assert.deepEqual(await ofTools(env, claude, {}), [], "uncapped: Claude's own search");
  assert.match(leftOut(await blockersOf(env, claude, {}, { capped: true }))[0]?.why ?? "", /no native search for claude-agent under a spend cap/);
  // The server's native, a ceiling: a capped run naming web_search is never given a search past the ceiling, whatever keys
  // the server holds: left out, saying the ceiling is why.
  const named = { ...claude, toolSettings: {} };
  const keyed = { ...env, FIRECRAWL_API_KEY: "not-a-secret", PARALLEL_API_KEY: "not-a-secret" };
  const ceiling = await blockersOf(keyed, named, native, { capped: true });
  assert.equal(refusing(ceiling), "");
  assert.match(leftOut(ceiling)[0]?.why ?? "", /the server's setting, native, is a ceiling/, "capped under the native ceiling: left out, not refused");
  // A provider whose key the server lacks: left out too, capped or not, its missing key named.
  const parallel = { ...codex, toolSettings: { web_search: { provider: "parallel" } } };
  for (const capped of [false, true]) {
    const keyless = await ofTools(env, parallel, {}, { capped });
    assert.equal(refusing(keyless), "", `a keyless pick${capped ? ", capped" : ""}: never refused`);
    assert.match(leftOut(keyless)[0]?.why ?? "", /^web_search is one of this agent's tools, and this run has none: parallel is picked, and it needs a Parallel key/);
    assert.deepEqual(keyless[0].missing, { tool: "web_search", vars: ["PARALLEL_API_KEY"] }, "the save's warning keeps naming the variable");
  }
  assert.deepEqual(await ofTools(keyed, named, native), [], "uncapped under the ceiling: the native search");
  assert.deepEqual(await ofTools(env, { ...claude, toolSettings: {} }, {}, { capped: true }), [], "capped on auto: keyless Exa, nothing to leave out");
  // A tool a harness does not bind (pi's alone) and one whose variables are unset: left out, saying why.
  assert.deepEqual(leftOut(await blockersOf(env, { ...codex, tools: ["subagent"], toolSettings: {} }, {})), [{ tool: "subagent", why: "subagent is one of this agent's tools, and this run has none: subagent runs on pi here; on codex it is not bound yet" }]);
  const fal = await blockersOf({ AGENT_MODEL: env.AGENT_MODEL, ANTHROPIC_API_KEY: "not-a-secret" }, { kind: "agentic", instructions: "Draw.", tools: ["fal"] }, {});
  assert.equal(refusing(fal), "");
  assert.match(leftOut(fal)[0]?.why ?? "", /^fal is one of this agent's tools, and this run has none: it needs /);
  // Set to deny, by the server or the agent: never left out, so its run keeps it and the gate refuses each call as
  // denied; never refused either. A key it lacks (fal) or a harness that does not bind it (subagent on codex) alike.
  const deny = (tool) => ({ [tool]: { permission: "deny" } });
  const keyless = { AGENT_MODEL: env.AGENT_MODEL, ANTHROPIC_API_KEY: "not-a-secret" };
  for (const by of ["server", "agent"]) {
    const set = (tool) => (by === "server" ? [{}, deny(tool)] : [deny(tool), {}]);
    const [falOwn, falServer] = set("fal");
    assert.deepEqual(await ofTools(keyless, { kind: "agentic", instructions: "Draw.", tools: ["fal"], toolSettings: falOwn }, falServer), [], `fal with no key, denied by the ${by}: neither left out nor refused`);
    const [subOwn, subServer] = set("subagent");
    assert.deepEqual(await ofTools(env, { ...codex, tools: ["subagent"], toolSettings: subOwn }, subServer), [], `subagent on codex, denied by the ${by}: neither left out nor refused`);
  }
  // A workflow's model node: a keyless pick set to deny is not left out either.
  const deniedNode = answerFlow();
  deniedNode.root.steps[0].tools = ["web_search"];
  assert.deepEqual(await ofTools(env, { kind: "workflow", workflow: deniedNode, toolSettings: { web_search: { provider: "parallel", permission: "deny" } } }, {}), [], "a model node's denied keyless pick: neither");
});

test("on a model the route translates onto the harness's wire (an Ollama model on Messages), the harness's own search never runs: native is unavailable, auto goes to Parallel or keyless Firecrawl and says why, in the resolver, capabilities and the run check", async () => {
  const ollama = "ollama/qwen3:8b";
  const unavailable = "unavailable: no native search for claude-agent on a model the route translates";
  const search = (input) => explainCapability("web_search", { ...base, facts: builtinFacts("claude-agent"), harness: "claude-agent", model: ollama, ...input });
  assert.deepEqual(search({ pick: "native" }), { resolves: unavailable, why: "no native search for claude-agent on a model the route translates" }, "native picked: never Claude's own search");
  assert.deepEqual(search({ override: "native" }).resolves, unavailable, "native picked for the agent: the same");
  assert.deepEqual(search({}), { resolves: "firecrawl-keyless", why: "Claude's own search does not run on a model the route translates; Firecrawl's free keyless search, no key, keyless Exa behind it" }, "auto: keyless Firecrawl, never an explicit pick of a search that cannot run");
  assert.deepEqual(search({ parallelKey: true, parallelKeyFrom: "server" }), { resolves: "parallel", why: "Claude's own search does not run on a model the route translates; your Parallel key (server)" }, "auto with the server's Parallel key");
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
  assert.equal(planeFor({}, tooling, denied, { run: true }).web_fetch, "firecrawl-keyless", "at its launch: a deny lifted mid-run is lifted at the next call");
  assert.equal(relaunchPlane({ web_fetch: "kernel" }, {}, tooling, denied).web_fetch, "unavailable: denied", "relaunched while denied: denied");
  assert.equal(relaunchPlane(undefined, {}, tooling, denied).web_fetch, "unavailable: denied", "a run made before its plane was kept: denied too");
  assert.equal(relaunchPlane({ web_fetch: "unavailable: denied" }, {}, tooling, {}).web_fetch, "firecrawl-keyless", "a deny lifted since is lifted");
  assert.equal(relaunchPlane({ web_fetch: "kernel" }, {}, tooling, denied, { first: true }).web_fetch, "firecrawl-keyless", "its first launch, from its start: as under ask, the gate refusing each call");
});
