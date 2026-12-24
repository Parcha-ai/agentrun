// Where a codex run's model requests go, and why they cannot: OpenAI with its key, or a gateway at its origin; any
// other provider, a missing key, or a gateway under a path the proxy cannot reach is a reason capabilities shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeOf, codexOf, priceOf, startedByNpx, startReason } from "../dist/adapters.js";
import { withClaudeLogin } from "../dist/claude-login.js";
import { linkHarnesses } from "./support.mjs";
import * as adapters from "../dist/adapters.js";
import * as files from "../dist/files.js";
import { HARNESS_INSTALLS, installLine } from "../dist/harness-install.js";
const CLAUDE_LOCK = HARNESS_INSTALLS["claude-agent"].lock;
import { fileURLToPath } from "node:url";
import { anthropicModelId, HarnessUnavailable, modelOn, providerFor } from "../dist/provider.js";
import { calculateCost } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";

const openai = { provider: "openai", modelId: "gpt-6-luna" };
const refused = (pattern) => (error) => error instanceof HarnessUnavailable && pattern.test(error.message);

test("codex's provider: OpenAI with its key; a gateway at its base, also given as base/v1; and why not otherwise", () => {
  const direct = providerFor("openai-responses", { OPENAI_API_KEY: "k-1" }, openai, "codex");
  assert.deepEqual([direct.origin, direct.credential()], ["https://api.openai.com", "k-1"]);
  for (const base of ["http://127.0.0.1:4000", "http://127.0.0.1:4000/", "http://127.0.0.1:4000/v1"]) {
    const gateway = providerFor("openai-responses", { AGENT_MODEL_BASE_URL: base, AGENT_MODEL_API_KEY: "gw" }, { provider: "agent-model", modelId: "x" }, "codex");
    assert.deepEqual([gateway.origin, gateway.credential()], ["http://127.0.0.1:4000", "gw"], base);
  }
  assert.equal(providerFor("openai-responses", { AGENT_MODEL_BASE_URL: "https://host.example/proxy/v1" }, openai, "codex").origin, "https://host.example/proxy", "a gateway under a path keeps it");
  assert.throws(() => providerFor("openai-responses", {}, openai, "codex"), refused(/OPENAI_API_KEY/));
  assert.throws(() => providerFor("openai-responses", { ANTHROPIC_API_KEY: "a" }, { provider: "anthropic", modelId: "claude-x" }, "codex"), refused(/codex runs OpenAI models/));
});

test("codex's price is the catalog's per million tokens, cached input at its own rate; a model with no price is unknown", () => {
  const models = { getModel: (_p, id) => (id === "priced" ? { cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0 } } : undefined) };
  assert.equal(priceOf({ model: { provider: "openai", modelId: "priced" }, models })("priced", { input: 1000, output: 100, cacheRead: 2000 }), (1000 * 1 + 100 * 2 + 2000 * 0.5) / 1e6);
  assert.equal(priceOf({ model: { provider: "openai", modelId: "unpriced" }, models })("unpriced", { input: 1, output: 1 }), null);
  // A price that names no cache rates (a gateway model priced by AGENT_MODEL_PRICE alone) prices cached tokens at none.
  const bare = { getModel: () => ({ cost: { input: 1, output: 2 } }) };
  assert.ok(Math.abs(priceOf({ model: { provider: "agent-model", modelId: "bare" }, models: bare })("bare", { input: 1000, output: 100, cacheRead: 2000 }) - (1000 * 1 + 100 * 2) / 1e6) < 1e-12);
});

test("a codex or claude-agent request whose prompt is past its model's long-context tier is priced at that tier, as pi-ai prices pi's; one at or under it stays at the base rates", () => {
  // The catalog's own entries, so the tiers are the ones a run is priced by: gpt-6.1-terra's above 272K prompt tokens,
  // claude-haiku-5-5's above 100K. The prompt is the request's input, cache reads and cache writes together.
  const catalog = builtinModels().getModels();
  const models = { getModel: (provider, id) => catalog.find((model) => model.provider === provider && model.id === id) };
  const wrong = [];
  const near = (actual, expected, label) => { if (!(Math.abs(actual - expected) < 1e-12)) wrong.push(`${label}: ${actual} != ${expected}`); };
  const cases = [
    // 20K new and 280K cached is a 300K prompt: the whole request at the tier ($2 in, $7.5 out, $0.1 cached), not $0.054.
    { label: "gpt-6.1-terra, 300K prompt", provider: "openai", id: "gpt-6.1-terra", usage: { input: 20_000, output: 4_000, cacheRead: 280_000 }, usd: (20_000 * 2 + 4_000 * 7.5 + 280_000 * 0.1) / 1e6 },
    { label: "claude-haiku-5-5, 115K prompt", provider: "anthropic", id: "claude-haiku-5-5", usage: { input: 10_000, output: 2_000, cacheRead: 100_000, cacheWrite: 5_000 }, usd: (10_000 * 0.5 + 2_000 * 2.5 + 100_000 * 0.05 + 5_000 * 0.625) / 1e6 },
    // The controls: a 120K prompt, and prompts exactly at each threshold, are priced at the base rates.
    { label: "gpt-6.1-terra, 120K prompt", provider: "openai", id: "gpt-6.1-terra", usage: { input: 20_000, output: 4_000, cacheRead: 100_000 }, usd: (20_000 * 1 + 4_000 * 5 + 100_000 * 0.05) / 1e6 },
    { label: "gpt-6.1-terra, 272K prompt", provider: "openai", id: "gpt-6.1-terra", usage: { input: 22_000, output: 1_000, cacheRead: 250_000 }, usd: (22_000 * 1 + 1_000 * 5 + 250_000 * 0.05) / 1e6 },
    { label: "claude-haiku-5-5, 100K prompt", provider: "anthropic", id: "claude-haiku-5-5", usage: { input: 10_000, output: 2_000, cacheRead: 85_000, cacheWrite: 5_000 }, usd: (10_000 * 0.1 + 2_000 * 0.5 + 85_000 * 0.01 + 5_000 * 0.125) / 1e6 },
  ];
  for (const { label, provider, id, usage, usd } of cases) {
    const priced = priceOf({ model: { provider, modelId: id }, models })(id, usage);
    near(priced, usd, label);
    // The same figure pi-ai books a pi run's request at (calculateCost), for the same entry and usage.
    const pi = calculateCost(models.getModel(provider, id), { cacheRead: 0, cacheWrite: 0, ...usage, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }).total;
    near(priced, pi, `${label}, against pi-ai`);
  }
  assert.deepEqual(wrong, []);
});

test("claude-agent's provider: Anthropic Messages only, at ANTHROPIC_BASE_URL's base or api.anthropic.com, with its key; serve's gateway neither disables it nor ever receives its requests", () => {
  const anthropic = { provider: "anthropic", modelId: "claude-haiku-5-5" };
  const key = `not-a-secret-${"a"}`;
  const direct = providerFor("anthropic-messages", { ANTHROPIC_API_KEY: key }, anthropic, "claude-agent");
  assert.deepEqual([direct.origin, direct.credential()], ["https://api.anthropic.com", key]);
  assert.equal(providerFor("anthropic-messages", { ANTHROPIC_API_KEY: key, ANTHROPIC_BASE_URL: "http://127.0.0.1:5000/" }, anthropic, "claude-agent").origin, "http://127.0.0.1:5000");
  // The other harnesses' gateway beside it: Claude still runs, at its own endpoint, never the gateway's.
  for (const [own, origin] of [[{}, "https://api.anthropic.com"], [{ ANTHROPIC_BASE_URL: "http://127.0.0.1:5000" }, "http://127.0.0.1:5000"]]) {
    const beside = providerFor("anthropic-messages", { ANTHROPIC_API_KEY: key, AGENT_MODEL_BASE_URL: "http://127.0.0.1:4000", AGENT_MODEL_API_KEY: "gw", ...own }, anthropic, "claude-agent");
    assert.deepEqual([beside.origin, beside.credential()], [origin, key]);
  }
  assert.equal(providerFor("anthropic-messages", { ANTHROPIC_API_KEY: key, ANTHROPIC_BASE_URL: "https://host.example/api" }, anthropic, "claude-agent").origin, "https://host.example/api", "an endpoint under a path keeps it");
  assert.throws(() => providerFor("anthropic-messages", {}, anthropic, "claude-agent"), refused(/ANTHROPIC_API_KEY/));
  assert.throws(() => providerFor("anthropic-messages", { ANTHROPIC_API_KEY: key }, { provider: "openai", modelId: "gpt-6-luna" }, "claude-agent"), refused(/claude-agent runs Anthropic models/));
});

test("the model id codex is given is the one model.ts chose: OpenAI's own id direct, the gateway's whole name through a gateway", async (t) => {
  const { chooseModel } = await import("../dist/model.js");
  // pi-ai's providers look for their key in the environment.
  const saved = process.env.OPENAI_API_KEY;
  t.after(() => (saved === undefined ? delete process.env.OPENAI_API_KEY : (process.env.OPENAI_API_KEY = saved)));
  process.env.OPENAI_API_KEY = `not-a-secret-${"direct"}`;
  const key = { OPENAI_API_KEY: process.env.OPENAI_API_KEY };
  assert.deepEqual((await chooseModel(key, "openai/gpt-6.1-sol")).model, { provider: "openai", modelId: "gpt-6.1-sol" }, "direct: OpenAI's id, the provider already taken out");
  const gateway = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1" };
  assert.equal((await chooseModel(gateway, "openai/gpt-6.1-sol")).model.modelId, "openai/gpt-6.1-sol", "through a gateway: its name, whole");
  assert.equal((await chooseModel({ ...gateway, AGENT_MODEL_GATEWAY_IDS: "bare" }, "openai/gpt-6.1-sol")).model.modelId, "gpt-6.1-sol", "unless the gateway takes bare ids");
  const bare = { ...gateway, AGENT_MODEL_GATEWAY_IDS: "bare", AGENT_MODEL: "team/model", AGENT_MODEL_FAST: "team/fast" };
  assert.equal((await chooseModel(bare, "team/model")).model.modelId, "team/model", "a configured id the picker lists goes as configured, not cut");
  assert.equal((await chooseModel(bare, "team/fast")).model.modelId, "team/fast", "so does a configured tier id");
  assert.equal((await chooseModel(bare, "openai/gpt-6.1-sol")).model.modelId, "gpt-6.1-sol", "any other ref is still cut");
});

test("the model id claude-agent sends and prices is Anthropic's own: dots as dashes, as a gateway such as OpenRouter names its models with dots", () => {
  assert.equal(anthropicModelId({ provider: "anthropic", modelId: "claude-sonnet-5.5" }), "claude-sonnet-5-5", "OpenRouter's name, as Anthropic's id");
  assert.equal(anthropicModelId({ provider: "anthropic", modelId: "claude-sonnet-5-5" }), "claude-sonnet-5-5", "Anthropic's own id, unchanged");
  assert.equal(anthropicModelId({ provider: "anthropic", modelId: "claude-haiku-5.5" }), "claude-haiku-5-5");
  assert.equal(anthropicModelId({ provider: "other", modelId: "a.b" }), "a.b", "another provider's id is never rewritten");
});

test("claude-agent's model is one provider and the model's own id: the doubled anthropic/anthropic/<model> is refused, naming the form to use", async () => {
  assert.deepEqual((await modelOn("anthropic-messages", {}, "anthropic/claude-sonnet-5.5", "claude-agent")), { model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } }, "the run's model is Anthropic's own id, for every lookup of it");
  const doubled = (await modelOn("anthropic-messages", {}, "anthropic/anthropic/claude-sonnet-5.5", "claude-agent"));
  assert.equal(doubled.host, false, "the revision's own model: a refusal at save, which no host setting fixes");
  assert.match(doubled.why, /name it anthropic\/claude-sonnet-5\.5\./);
  assert.equal((await modelOn("anthropic-messages", { AGENT_MODEL: "anthropic/anthropic/claude-haiku-5.5" }, undefined, "claude-agent")).host, true, "the host's default: a setting of the host");
});

test("a gateway base with a path: codex sends to <base>/v1/responses and claude-agent to <base>/v1/messages, a trailing /v1 taken once, so one OpenRouter-style base serves both", () => {
  const anthropic = { provider: "anthropic", modelId: "claude-sonnet-5-5" };
  const key = `not-a-secret-${"k"}`;
  // What each base gives: the base the proxy appends the route's /v1/... to.
  for (const [base, joined] of [
    ["https://gw.example", "https://gw.example"],
    ["https://gw.example/v1", "https://gw.example"],
    ["https://gw.example/api", "https://gw.example/api"],
    ["https://gw.example/api/v1", "https://gw.example/api"],
    ["https://gw.example/api/v1/", "https://gw.example/api"],
  ]) {
    assert.equal(providerFor("openai-responses", { AGENT_MODEL_BASE_URL: base, AGENT_MODEL_API_KEY: key }, { provider: "agent-model", modelId: "x" }, "codex").origin, joined, `codex, ${base}`);
    assert.equal(providerFor("anthropic-messages", { ANTHROPIC_API_KEY: key, ANTHROPIC_BASE_URL: base }, anthropic, "claude-agent").origin, joined, `claude-agent, ${base}`);
  }
});

test("a gateway base that could send a key somewhere else than it reads is refused before any request, naming its setting", () => {
  const anthropic = { provider: "anthropic", modelId: "claude-sonnet-5-5" };
  const key = `not-a-secret-${"k"}`;
  for (const base of [
    // A base naming a user, built in two parts so the source holds no URL with a credential in it.
    "https://user" + ":pw@gw.example/api",
    "https://gw.example/api?route=x",
    "https://gw.example/api#frag",
    "https://gw.example/api/../other",
    "https://gw.example/./api",
    "https://gw.example/api/%2e%2e/other",
    "https://gw.example/%2E/api",
    // A backslash is a path separator to the URL parser, so dot segments between backslashes resolve too.
    "https://gw.example/api\\..\\other",
    "https://gw.example/api\\%2e%2e\\other",
    "http://gw.example/api",
    "https://gw.example/ api",
    " https://gw.example/api",
    "not a url",
  ]) {
    assert.throws(() => providerFor("openai-responses", { AGENT_MODEL_BASE_URL: base, AGENT_MODEL_API_KEY: key }, { provider: "agent-model", modelId: "x" }, "codex"), refused(/AGENT_MODEL_BASE_URL/), `codex, ${base}`);
    assert.throws(() => providerFor("anthropic-messages", { ANTHROPIC_API_KEY: key, ANTHROPIC_BASE_URL: base }, anthropic, "claude-agent"), refused(/ANTHROPIC_BASE_URL/), `claude-agent, ${base}`);
  }
  // A loopback gateway may be plain http (a local server, or a test's).
  assert.equal(providerFor("openai-responses", { AGENT_MODEL_BASE_URL: "http://127.0.0.1:4000/api/v1" }, { provider: "agent-model", modelId: "x" }, "codex").origin, "http://127.0.0.1:4000/api");
  assert.equal(providerFor("anthropic-messages", { ANTHROPIC_API_KEY: key, ANTHROPIC_BASE_URL: "http://localhost:5000" }, anthropic, "claude-agent").origin, "http://localhost:5000");
});

/** An installed SDK as claudeOf loads it (harness-install.ts loadSdk): a test's, which no adapter here runs. */
const loadedSdk = async (version) => ({ sdk: { query() {} }, sdkVersion: version, cliPath: "/nowhere/claude", mcp: { server: {}, types: {} } });

test("claude-agent with Claude Code not installed in the data, and no key: the reason is the install, with the command that installs it into the data's harnesses, never the key a person would set first", async (t) => {
  const data = mkdtempSync(join(tmpdir(), "agentrun-adapters-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const needs = { model: { provider: "anthropic", modelId: "claude-haiku-5-5" }, models: { getModel: () => undefined } };
  await assert.rejects(claudeOf({ AGENTRUN_SERVE_DATA: data }, needs), (error) => {
    assert.ok(error instanceof HarnessUnavailable, String(error));
    assert.match(error.message, /not installed/);
    assert.ok(error.message.includes(installLine(join(data, "harnesses", "claude-agent"), CLAUDE_LOCK)), error.message);
    // The locked install, exactly: npm ci in a fresh directory with no script, then that put in place of the harnesses.
    const [dir, shipped] = [join(data, "harnesses", "claude-agent"), fileURLToPath(new URL("../harnesses/claude-agent/", import.meta.url))];
    assert.equal(installLine(dir, CLAUDE_LOCK), `rm -rf ${dir}.new && mkdir -p ${dir}.new && cp ${join(shipped, "package.json")} ${join(shipped, "package-lock.json")} ${dir}.new/ && npm ci --prefix ${dir}.new --ignore-scripts --include=optional && (chmod -R u+w ${dir} 2>/dev/null || true) && rm -rf ${dir} && mv ${dir}.new ${dir}`);
    assert.doesNotMatch(error.message, /ANTHROPIC_API_KEY/);
    return true;
  });
  // With the SDK in place, a missing key is still said.
  const real = await import("@parcha/agentrun-harness-claude");
  const load = async () => ({ ...real, claudeAgentAdapter: () => ({ id: "claude-agent" }) });
  await assert.rejects(claudeOf({}, needs, load, loadedSdk), refused(/claude-agent needs ANTHROPIC_API_KEY/));
});

test("claude-agent's adapter is handed the SDK, its CLI and the MCP library as the install loaded them, and the adapter's own install line is the data's", async () => {
  const real = await import("@parcha/agentrun-harness-claude");
  const given = [];
  const load = async () => ({ ...real, claudeAgentAdapter: (options) => (given.push(options), { id: "claude-agent" }) });
  const needs = { model: { provider: "anthropic", modelId: "claude-haiku-5-5" }, models: { getModel: () => undefined } };
  const env = { ANTHROPIC_API_KEY: `not-a-secret-${"k"}`, AGENTRUN_SERVE_DATA: "/d" };
  const sdk = await loadedSdk("0.3.355");
  await claudeOf(env, needs, load, async () => sdk);
  assert.deepEqual([given[0].sdk, given[0].sdkVersion, given[0].cliPath, given[0].mcp], [sdk.sdk, "0.3.355", "/nowhere/claude", sdk.mcp]);
  // Sub-agents on the host's model route alone: the plan's login books none of their requests, so a run on it has none.
  const subagents = { maxThreads: 2, maxDepth: 1 };
  await claudeOf(env, { ...needs, subagents }, load, async () => sdk);
  await claudeOf(withClaudeLogin(env, { dir: "/d/login", profiles: "/d/login/anthropic" }), { ...needs, subagents }, load, async () => sdk);
  assert.deepEqual(given.slice(1).map((one) => [one.login !== undefined, one.subagents]), [[false, subagents], [true, undefined]]);
  // The adapter's refusal names a project's install line; serve's names the data's harnesses directory instead.
  const unpinned = async () => ({ ...real, claudeAgentAdapter: () => { throw new real.ClaudeAgentPinMismatch("cli_version", real.CLAUDE_AGENT_CLI_VERSION, "0.0.1", "/nowhere/claude"); } });
  const pinned = async () => ({ ...real, claudeAgentAdapter: () => { throw new real.ClaudeAgentNotInstalled("no CLI here", real.CLAUDE_AGENT_SDK_INSTALL); } });
  for (const broken of [unpinned, pinned]) {
    await assert.rejects(claudeOf(env, needs, broken, async () => sdk), (error) => {
      assert.ok(error instanceof HarnessUnavailable, String(error));
      assert.ok(error.message.includes(installLine("/d/harnesses/claude-agent", CLAUDE_LOCK)), error.message);
      assert.ok(!error.message.includes(real.CLAUDE_AGENT_SDK_INSTALL), error.message);
      return true;
    });
  }
});

test("claude-agent's native skills reach the adapter as serve gives them, and an adapter with none is given no skills option", async () => {
  const real = await import("@parcha/agentrun-harness-claude");
  const given = [];
  const load = async () => ({ ...real, claudeAgentAdapter: (options) => (given.push(options), { id: "claude-agent" }) });
  const needs = { model: { provider: "anthropic", modelId: "claude-haiku-5-5" }, models: { getModel: () => undefined } };
  const env = { ANTHROPIC_API_KEY: `not-a-secret-${"k"}` };
  const skills = [{ name: "cite", files: { "SKILL.md": "---\nname: cite\ndescription: Cite sources.\n---\nCite.\n", "reference/sources.md": "Primary first.\n" } }];
  await claudeOf(env, { ...needs, skills }, load, loadedSdk);
  await claudeOf(env, { ...needs, skills: [] }, load, loadedSdk);
  await claudeOf(env, needs, load, loadedSdk);
  assert.deepEqual(given[0].skills, skills, "the skills, as given");
  assert.deepEqual(given.slice(1).map((options) => "skills" in options), [false, false], "none: no option, so the adapter keeps its Skill tool off");
});

test("a run's clock (a template eval case's now) reaches claude-agent's adapter, whose turn date reads it; a run with none hands no clock", async () => {
  const real = await import("@parcha/agentrun-harness-claude");
  const given = [];
  const load = async () => ({ ...real, claudeAgentAdapter: (options) => (given.push(options), { id: "claude-agent" }) });
  const needs = { model: { provider: "anthropic", modelId: "claude-haiku-5-5" }, models: { getModel: () => undefined } };
  const env = { ANTHROPIC_API_KEY: `not-a-secret-${"k"}` };
  const now = () => new Date("2026-11-14T09:00:00Z");
  await claudeOf(env, { ...needs, now }, load, loadedSdk);
  await claudeOf(env, needs, load, loadedSdk);
  assert.equal(given[0].now, now);
  assert.equal("now" in given[1], false, "the real clock: the adapter's own default");
});

test("a run's time zone reaches claude-agent's adapter, whose turn date reads it; a run with none hands no zone", async () => {
  const real = await import("@parcha/agentrun-harness-claude");
  const given = [];
  const load = async () => ({ ...real, claudeAgentAdapter: (options) => (given.push(options), { id: "claude-agent" }) });
  const needs = { model: { provider: "anthropic", modelId: "claude-haiku-5-5" }, models: { getModel: () => undefined } };
  const env = { ANTHROPIC_API_KEY: `not-a-secret-${"k"}` };
  await claudeOf(env, { ...needs, zone: "America/Los_Angeles" }, load, loadedSdk);
  await claudeOf(env, needs, load, loadedSdk);
  assert.equal(given[0].zone, "America/Los_Angeles");
  assert.equal("zone" in given[1], false, "no zone: the adapter's own default");
});

test("each adapter harness's check of skills is its own package's skillProblems, by its table entry (packageSkillCheck); none where a package has no check of its own (each package is a dependency of serve, so it is never missing)", async () => {
  const [{ packageSkillCheck }, { builtinHarness }, claude, codex, opencode] = await Promise.all([import("../dist/adapters.js"), import("../dist/harness-table.js"), import("@parcha/agentrun-harness-claude"), import("@parcha/agentrun-harness-codex"), import("../dist/harness-opencode/index.js")]);
  for (const [id, pkg] of [["claude-agent", claude], ["codex", codex], ["opencode", opencode]]) assert.equal(typeof pkg.skillProblems, "function", `${id}'s package has a check of its own`);
  for (const [id, pkg] of [["claude-agent", claude], ["codex", codex]]) assert.equal(await builtinHarness(id).skillCheck(), pkg.skillProblems, `${id}'s entry: its own package's function, not a copy`);
  // OpenCode is handed each SKILL.md as servedSkill writes it (opencodeOf): its entry checks that served form with its
  // package's own function.
  const check = await builtinHarness("opencode").skillCheck();
  const one = [{ name: "cite", files: { "SKILL.md": "---\nname: cite\ndescription: How to cite\n---\nCite.\n" } }];
  assert.deepEqual(check(one), opencode.skillProblems(one));
  assert.equal(builtinHarness("pi").skillCheck, undefined, "pi loads no skills itself: its prompt keeps them");
  assert.equal(await packageSkillCheck(async () => ({ ...claude, skillProblems: undefined })), undefined, "a package with no check of its own: none");
});

const SERVE = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

// What a run from npx says to do about a missing harness: one command that starts this same AgentRun again with the
// harness's package beside it (OpenCode's alone: claude-agent and codex install themselves into the data). `none` stands in
// for nothing installed beside the server.
const none = () => undefined;
/** A home directory for the hints to name: any absolute path. */
const HOME_DIR = "/h/person";
const home = (more = {}) => ({ HOME: HOME_DIR, ...more });

test("codex with Codex not installed in the data, or not its pinned build: the reason names the command that installs it into the data's harnesses, never an npx or npm line beside the server", async (t) => {
  const data = mkdtempSync(join(tmpdir(), "agentrun-adapters-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const codex = await import("@parcha/agentrun-harness-codex");
  const needs = { model: { provider: "openai", modelId: "gpt-6-luna" }, models: { getModel: () => undefined } };
  const line = installLine(join(data, "harnesses", "codex"), HARNESS_INSTALLS.codex.lock);
  assert.match(line, / npm ci --prefix \S+ --ignore-scripts --include=optional && /);
  const reason = (load) => codexOf({ AGENTRUN_SERVE_DATA: data, OPENAI_API_KEY: `not-a-secret-${"k"}` }, needs, load).then(() => assert.fail("refused"), (error) => (assert.ok(error instanceof HarnessUnavailable, String(error)), error.message));
  const missing = await reason(async () => codex);
  assert.match(missing, /^Codex \(@openai\/codex@0\.179\.0\) is not installed in /);
  assert.ok(missing.includes(line), missing);
  assert.doesNotMatch(missing, /npx -p|npm install /);
  // Installed, but not the pinned build: the adapter's own words, with the line that installs it into the data.
  await linkHarnesses(data);
  const unpinned = async () => ({ ...codex, verifyCodexAsync: async () => { throw new codex.CodexPinMismatch("version", codex.CODEX_VERSION, "0.0.1", "/x/codex"); } });
  const off = await reason(unpinned);
  assert.match(off, /is not the pinned build/);
  assert.ok(off.includes(line) && !off.includes(codex.CODEX_INSTALL), off);
  assert.equal(startReason(new HarnessUnavailable("codex needs OPENAI_API_KEY, or a gateway in AGENT_MODEL_BASE_URL.")), "codex needs OPENAI_API_KEY, or a gateway in AGENT_MODEL_BASE_URL.", "a reason a setting fixes: as it is");
});


test("demo: run from npx, a missing OpenCode says the npx line that starts this same AgentRun with it, on this server's store, keeping the other harnesses here", async () => {
  const opencode = await import("../dist/harness-opencode/index.js");
  const absent = async () => ({ ...opencode, verifyOpenCodeAsync: async () => { throw new opencode.OpenCodeNotInstalled("no binary for this platform"); } });
  const needs = { model: { provider: "openai", modelId: "gpt-6-luna" }, models: { getModel: () => undefined } };
  const store = `${HOME_DIR}/store`;
  const reason = await adapters.opencodeOf({ AGENTRUN_SERVE_DATA: store }, needs, absent, true).then(() => assert.fail("refused"), (error) => (assert.ok(error instanceof HarnessUnavailable, String(error)), error.message));
  assert.ok(reason.endsWith(`; restart AgentRun with it: npx -p @parcha/agentrun-serve@${SERVE} -p opencode-ai@1.19.5 agentrun-serve --data ${store}`), reason);
});

test("demo: a server started by npx @parcha/agentrun hints that same command, one line for an OpenCode user: the server at its version and OpenCode beside it, on ~/.agentrun", () => {
  const sdk = "opencode-ai@1.19.5";
  const env = home({ AGENTRUN_NPX_PACKAGE: "@parcha/agentrun@0.3.0", AGENTRUN_SERVE_DATA: `${HOME_DIR}/.agentrun` });
  assert.equal(adapters.npxLine?.(sdk, env, none), `npx -p @parcha/agentrun@0.3.0 -p @parcha/agentrun-serve@${SERVE} -p ${sdk} agentrun --data ${HOME_DIR}/.agentrun`);
  // A Codex beside the server (an older install) is never kept: Codex installs itself into the data.
  assert.equal(adapters.npxLine?.(sdk, env, (name) => (name === "@openai/codex" ? "0.164.0" : undefined)), `npx -p @parcha/agentrun@0.3.0 -p @parcha/agentrun-serve@${SERVE} -p ${sdk} agentrun --data ${HOME_DIR}/.agentrun`);
  // Every version of the command gets the server pinned: 0.3.1 fetches the server on its own, and only the pin puts the
  // harness's package beside the server that runs.
  assert.equal(adapters.npxLine?.(sdk, { ...env, AGENTRUN_NPX_PACKAGE: "@parcha/agentrun@0.3.1" }, none), `npx -p @parcha/agentrun@0.3.1 -p @parcha/agentrun-serve@${SERVE} -p ${sdk} agentrun --data ${HOME_DIR}/.agentrun`);
  // Only this command's own package at a version is taken from the environment: anything else hints the server's own.
  for (const door of ["@parcha/agentrun", "@parcha/agentrun@latest; rm -rf ~", "other@1.0.0", "@parcha/agentrun-serve@1.0.0"]) {
    assert.equal(adapters.npxLine?.(sdk, { ...env, AGENTRUN_NPX_PACKAGE: door }, none), `npx -p @parcha/agentrun-serve@${SERVE} -p ${sdk} agentrun-serve --data ${HOME_DIR}/.agentrun`, door);
  }
});

// npx @parcha/agentrun keeps its data in ~/.agentrun and hands it to the server as --data; agentrun-serve's own default
// is ~/.local/share/agentrun/agents. A hint names the store whenever the command it names would not open it by default.
test("the hinted command opens the store this server has: npx @parcha/agentrun's line always names it; agentrun-serve's names any but its own default", () => {
  const sdk = "opencode-ai@1.19.5";
  const npx = (env) => adapters.npxLine?.(sdk, { AGENTRUN_NPX_PACKAGE: "@parcha/agentrun@0.3.0", ...env }, none);
  const serve = (env) => adapters.npxLine?.(sdk, env, none);
  const agentrun = `npx -p @parcha/agentrun@0.3.0 -p @parcha/agentrun-serve@${SERVE} -p ${sdk} agentrun`;
  const plain = `npx -p @parcha/agentrun-serve@${SERVE} -p ${sdk} agentrun-serve`;
  // agentrun-serve's default, which its import and reset-password share; npx @parcha/agentrun never relies on it.
  assert.equal(files.defaultData?.(home()), join(HOME_DIR, ".local", "share", "agentrun", "agents"));
  assert.equal(files.defaultData?.(home({ XDG_DATA_HOME: "/data/xdg" })), join("/data/xdg", "agentrun", "agents"));
  assert.equal(files.DATA_ENV, "AGENTRUN_SERVE_DATA");
  assert.equal(npx(home({ AGENTRUN_SERVE_DATA: `${HOME_DIR}/.agentrun` })), `${agentrun} --data ${HOME_DIR}/.agentrun`, "~/.agentrun, as an absolute path");
  assert.equal(npx(home({ AGENTRUN_SERVE_DATA: `${HOME_DIR}/.local/share/agentrun/agents` })), `${agentrun} --data ${HOME_DIR}/.local/share/agentrun/agents`, "a store given with --data, even agentrun-serve's default: without it the command would open ~/.agentrun");
  assert.equal(npx(home({ AGENTRUN_SERVE_DATA: `${HOME_DIR}/my agents/it's` })), `${agentrun} --data '${HOME_DIR}/my agents/it'\\''s'`, "quoted for the shell");
  assert.equal(npx(home({ AGENTRUN_SERVE_DATA: "relative/store" })), `${agentrun} --data ${join(process.cwd(), "relative", "store")}`, "a relative --data, made absolute, so the line opens it from any directory");
  assert.equal(npx(home()), agentrun, "a server that does not say where its store is: none named");
  assert.equal(serve(home({ AGENTRUN_SERVE_DATA: `${HOME_DIR}/.local/share/agentrun/agents` })), plain, "agentrun-serve's own default: no --data");
  assert.equal(serve(home({ AGENTRUN_SERVE_DATA: `${HOME_DIR}/.local/share/agentrun/agents/` })), plain, "the same directory, however it is written");
  assert.equal(serve(home({ XDG_DATA_HOME: "/data/xdg", AGENTRUN_SERVE_DATA: "/data/xdg/agentrun/agents" })), plain, "XDG_DATA_HOME's default");
  assert.equal(serve(home({ AGENTRUN_SERVE_DATA: `${HOME_DIR}/.agentrun` })), `${plain} --data ${HOME_DIR}/.agentrun`);
});

// A person who started AgentRun with `npx -y … --port 8123 --no-open` gets a hint that keeps those, so running it verbatim
// starts the server they had: npx's own -y (npm hands it on as npm_config_yes), the port they named, and no browser.
// The server records what it was started with (AGENTRUN_SERVE_PORT, the port when one was named; AGENTRUN_SERVE_OPEN, 1
// with --open, 0 without); a flag the person did not give is never added.
test("the hinted command keeps how AgentRun was started: npx's -y, the --port named, and --no-open; none added when not given", () => {
  const spec = "opencode-ai@1.19.5";
  const door = { AGENTRUN_NPX_PACKAGE: "@parcha/agentrun@0.3.0", AGENTRUN_SERVE_DATA: `${HOME_DIR}/.agentrun` };
  const pkgs = `-p @parcha/agentrun@0.3.0 -p @parcha/agentrun-serve@${SERVE} -p ${spec}`;
  // npx @parcha/agentrun: --open unless --no-open (its start.mjs), so the server's 0 is the person's --no-open.
  assert.equal(adapters.npxLine?.(spec, home({ ...door, npm_config_yes: "true", AGENTRUN_SERVE_PORT: "8123", AGENTRUN_SERVE_OPEN: "0" }), none), `npx -y ${pkgs} agentrun --data ${HOME_DIR}/.agentrun --port 8123 --no-open`, "all three kept");
  assert.equal(adapters.npxLine?.(spec, home({ ...door, AGENTRUN_SERVE_OPEN: "1" }), none), `npx ${pkgs} agentrun --data ${HOME_DIR}/.agentrun`, "none given: none added (the browser opens as it did)");
  assert.equal(adapters.npxLine?.(spec, home({ ...door, npm_config_yes: "false", AGENTRUN_SERVE_PORT: "7340", AGENTRUN_SERVE_OPEN: "1" }), none), `npx ${pkgs} agentrun --data ${HOME_DIR}/.agentrun --port 7340`, "-y only when npx had it; the port when it was named, its default included");
  // agentrun-serve itself: it opens no browser unless --open, which the hint then keeps.
  const plain = `npx -y -p @parcha/agentrun-serve@${SERVE} -p ${spec} agentrun-serve`;
  assert.equal(adapters.npxLine?.(spec, home({ npm_config_yes: "true", AGENTRUN_SERVE_PORT: "9000", AGENTRUN_SERVE_OPEN: "1" }), none), `${plain} --port 9000 --open`);
  assert.equal(adapters.npxLine?.(spec, home({ npm_config_yes: "true", AGENTRUN_SERVE_OPEN: "0" }), none), plain, "no --open given: none added");
  // A port that is not one is never put in a command.
  assert.equal(adapters.npxLine?.(spec, home({ ...door, AGENTRUN_SERVE_PORT: "80; rm -rf ~", AGENTRUN_SERVE_OPEN: "1" }), none), `npx ${pkgs} agentrun --data ${HOME_DIR}/.agentrun`);
});

test("the server records how it was started for its hints: the port when --port named one, and whether --open was given", async () => {
  const { startedWith } = await import("../dist/adapters.js");
  assert.deepEqual(startedWith?.({ port: "8123", open: false }), { AGENTRUN_SERVE_PORT: "8123", AGENTRUN_SERVE_OPEN: "0" });
  assert.deepEqual(startedWith?.({ open: true }), { AGENTRUN_SERVE_OPEN: "1" });
});

test("npx is told by where serve's files are: under npm's _npx cache, not a project's node_modules, and not this checkout", () => {
  assert.equal(startedByNpx("/var/cache/npm/_npx/one-run/node_modules/@parcha/agentrun-serve/dist/adapters.js"), true);
  assert.equal(startedByNpx("/work/app/node_modules/@parcha/agentrun-serve/dist/adapters.js"), false, "a project's install");
  assert.equal(startedByNpx("/work/_npx-notes/node_modules/@parcha/agentrun-serve/dist/adapters.js"), false, "a directory merely named like it");
  assert.equal(startedByNpx(), false, "this checkout's build");
});

test("OpenCode's skills are checked as it is handed them: a skill set at its 1 MiB limit as written, which servedSkill's quotes put past it, is refused by the check, so systemOf never hands it on to grow past the limit in opencodeOf", async () => {
  const [{ builtinHarness }, { servedSkill }, { SKILL_BYTES }] = await Promise.all([import("../dist/harness-table.js"), import("../dist/learn/workflow-draft.js"), import("@parcha/agentrun-kernel")]);
  const check = await builtinHarness("opencode").skillCheck();
  const head = "---\nname: big\ndescription: A large reference\n---\n";
  const at = [{ name: "big", files: { "SKILL.md": head + "x".repeat(SKILL_BYTES - Buffer.byteLength(head)) } }];
  assert.equal(Buffer.byteLength(at[0].files["SKILL.md"]), SKILL_BYTES, "at the limit as written");
  assert.ok(Buffer.byteLength(servedSkill(at[0].files["SKILL.md"])) > SKILL_BYTES, "past it as served");
  assert.match(check(at).join("\n"), /more than 1048576/, "refused as served");
  // One that fits as served is taken.
  const under = [{ name: "big", files: { "SKILL.md": head + "x".repeat(SKILL_BYTES - Buffer.byteLength(servedSkill(head))) } }];
  assert.ok(Buffer.byteLength(servedSkill(under[0].files["SKILL.md"])) <= SKILL_BYTES);
  assert.deepEqual(check(under), []);
});
