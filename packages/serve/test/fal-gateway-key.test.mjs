// fal on the model gateway (fal-gateway.ts): where its key comes from, what an agent sets, and how the server lists it.
// The key is the run's own model key alone, laid on the claim's tool environment as a reader (a symbol: no spawn, no JSON
// and no list of the environment's names carries it), only where it was handed for the gateway the tool sends to. The
// models and their prices are the agent's own (definition.tool_settings.fal.models), never the server's: the caller that
// owns the gateway sends its price list with the agent. The tool is offered only where a model gateway is named.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { layGatewayRunKey } from "../dist/runner/claim-secrets.js";
import { gatewayRunKeyOf } from "../dist/gateway-run-key.js";
import { FAL_TOOL, falSaveWarnings, falStartWords } from "../dist/fal-gateway.js";
import { falModelsOf, falOperatorPrices } from "../dist/fal-gateway-models.js";
import { TOOLS, toolsView } from "../dist/tools.js";
import { isAskable, isHostTool, isTableTool, isWebHostTool, replayOf } from "../dist/tool-list.js";
import { canonicalToolSettings, settingsIssues } from "../dist/tool-plane.js";
import { webHostTools } from "../dist/runner/adapter-run-spec.js";
import { serve, withEnv } from "./support.mjs";
import { forRun, runEnv } from "../dist/runner/run-env.js";

const KEY = "sk-run-key-1";
const held = (origin, key = KEY) => ({ origin, key: () => key });

test("the run's key is laid as a reader on the tool environment, only for the gateway it was handed for", () => {
  const env = { AGENT_MODEL_BASE_URL: "https://gw.example/v1", PATH: "/usr/bin" };
  layGatewayRunKey(env, held("https://gw.example"));
  assert.equal(gatewayRunKeyOf(env)?.(), KEY);
  assert.deepEqual(Object.keys(env), ["AGENT_MODEL_BASE_URL", "PATH"], "no variable a spawn or a child's environment lists");
  assert.ok(!JSON.stringify(env).includes(KEY), "nothing serialized carries it");
  assert.equal(gatewayRunKeyOf({ ...env })?.(), KEY, "a spread copy (the CLI spec's tool environment) still reads it");
  const child = Object.fromEntries(Object.entries(env));
  assert.equal(gatewayRunKeyOf(child), undefined, "a child environment built from its names does not");

  const elsewhere = { AGENT_MODEL_BASE_URL: "https://gw.example" };
  layGatewayRunKey(elsewhere, held("https://other.example"));
  assert.equal(gatewayRunKeyOf(elsewhere), undefined, "a key handed for another origin is never laid");
  const none = { PATH: "/usr/bin" };
  layGatewayRunKey(none, held("https://gw.example"));
  assert.equal(gatewayRunKeyOf(none), undefined, "no gateway named: none");
  const keyless = { AGENT_MODEL_BASE_URL: "https://gw.example" };
  layGatewayRunKey(keyless, undefined);
  assert.equal(gatewayRunKeyOf(keyless), undefined, "no key holder: none");
  const later = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:4000" };
  let now;
  layGatewayRunKey(later, { origin: "http://127.0.0.1:4000", key: () => now });
  assert.equal(gatewayRunKeyOf(later)?.(), undefined, "a run on the server's key holds none of its own yet");
  now = "sk-from-a-message";
  assert.equal(gatewayRunKeyOf(later)?.(), "sk-from-a-message", "read at each request: a message's key from then on");
});

test("fal is a host tool of the table, every harness's, never replayed after a crash, needing a model gateway or the server's own fal key", () => {
  assert.equal(FAL_TOOL, "fal");
  assert.ok(TOOLS.fal, "in the table");
  assert.ok(isTableTool("fal") && isWebHostTool("fal") && isHostTool("fal") && isAskable("fal"));
  assert.equal(replayOf("fal"), "never", "a submit is a charge: a call a crash cut off is answered interrupted, never sent again");
  assert.deepEqual([TOOLS.fal.needs, TOOLS.fal.needsOneOf], [[], ["AGENT_MODEL_BASE_URL", "FAL_KEY"]]);
  const off = toolsView({}).find((one) => one.name === "fal");
  assert.equal(off.available, false);
  assert.match(off.reason, /AGENT_MODEL_BASE_URL, set where the server starts; or a fal key: save one in Settings → API Keys/);
  for (const env of [{ AGENT_MODEL_BASE_URL: "https://gw.example" }, { FAL_KEY: "fal-server-key-1" }]) {
    assert.equal(toolsView(env).find((one) => one.name === "fal").available, true, JSON.stringify(Object.keys(env)));
  }
});

test("an agent's fal models: its own setting, a list of exact fal model ids; the shape before ({id: price}) still reads, for its ids", () => {
  const good = { fal: { models: ["fal-ai/flux/schnell", "bytedance/seedance-2.0/image-to-video", "fal-ai/kling-video/v2.1/standard/text-to-video"] } };
  assert.deepEqual(settingsIssues(good, "definition.tool_settings", "agent"), []);
  const before = { fal: { models: { "fal-ai/flux/schnell": 0.003, "fal-ai/ideogram/v3": 0 } } };
  assert.deepEqual(settingsIssues(before, "definition.tool_settings", "agent"), [], "the shape before reads, a $0 among it");
  assert.deepEqual(falModelsOf(before.fal.models), ["fal-ai/flux/schnell", "fal-ai/ideogram/v3"], "for its ids alone");
  assert.deepEqual(falModelsOf(good.fal.models), good.fal.models);
  const issue = (value, layer = "agent") => settingsIssues(value, "t", layer);
  assert.equal(issue(good, "server")[0]?.reason, "not_allowed", "never the server's settings");
  assert.equal(issue({ web_save: { models: ["fal-ai/flux/schnell"] } })[0]?.reason, "not_allowed", "on fal only");
  for (const bad of [{}, [], "x", 7, ["fal-ai/flux/schnell", "fal-ai/flux/schnell"], [3], ["fal-ai/flux/schnell%2F..%2Fdev"], ["fal-ai/flux/../dev"], ["fal-ai/flux/schnell/"], ["fal-ai"], ["fal-ai/flux/requests/x"], { "fal-ai/flux/schnell": -1 }, { "fal-ai/flux/schnell": "0.003" }, { "fal-ai/flux/schnell": 1e6 }, { "fal-ai/flux/../dev": 0.003 }]) {
    assert.ok(issue({ fal: { models: bad } }).length > 0, `refused: ${JSON.stringify(bad)}`);
  }
  assert.deepEqual(canonicalToolSettings({ fal: { permission: "allow", models: ["fal-ai/z", "fal-ai/a"] } }), { fal: { models: ["fal-ai/a", "fal-ai/z"], permission: "allow" } }, "kept, in one form");
  assert.deepEqual(canonicalToolSettings({ fal: { models: { "fal-ai/z": 1, "fal-ai/a": 2 } } }), { fal: { models: { "fal-ai/a": 2, "fal-ai/z": 1 } } }, "the shape before kept as written: a save warns of it");
});

test("the operator's fal prices (AGENT_FAL_PRICES): a JSON object of fal model id to the USD of one job, above 0; anything else is an issue, never a price", () => {
  assert.equal(falOperatorPrices({}), undefined);
  assert.deepEqual([...falOperatorPrices({ AGENT_FAL_PRICES: '{"fal-ai/flux/schnell": 0.003}' }).prices], [["fal-ai/flux/schnell", 0.003]]);
  for (const bad of ["not json", "[]", '{"fal-ai/flux/schnell": 0}', '{"fal-ai/flux/schnell": -1}', '{"fal-ai/flux/schnell": 101}', '{"fal-ai/flux/schnell": "0.003"}', '{"fal-ai/../x": 0.003}']) {
    assert.match(falOperatorPrices({ AGENT_FAL_PRICES: bad }).issue, /AGENT_FAL_PRICES/, bad);
  }
});

test("a save warns of prices written beside an agent's fal models, which are not used, and of an operator price list that does not read; it never refuses", () => {
  const gateway = { AGENT_MODEL_BASE_URL: "https://gw.example", AGENT_FAL_PRICES: '{"fal-ai/flux/schnell": 0.003}' };
  const before = falSaveWarnings({ fal: { models: { "fal-ai/flux/schnell": 0, "fal-ai/flux/dev": 0.025 } } }, gateway);
  assert.deepEqual(before.map((w) => [w.field, w.reason]), [["definition.tool_settings.fal.models", "not_an_option"]], "a model the operator does not price is priced at fal's price: nothing to warn of");
  assert.match(before[0].message, /the prices written beside them are not used, and each job is held and booked at the operator's price for its model where it names one \(AGENT_FAL_PRICES, this server's config\), else fal's list price for its input/);
  assert.deepEqual(falSaveWarnings({ fal: { models: ["fal-ai/flux/schnell"] } }, gateway), [], "ids alone, each priced: nothing to say");
  assert.deepEqual(falSaveWarnings({ fal: { models: ["fal-ai/flux/schnell"] } }, { AGENT_MODEL_BASE_URL: "https://gw.example" }), [], "no operator list: each job at fal's price");
  const broken = falSaveWarnings({ fal: { models: ["fal-ai/flux/schnell"] } }, { AGENT_MODEL_BASE_URL: "https://gw.example", AGENT_FAL_PRICES: "[]" });
  assert.deepEqual(broken.map((w) => w.reason), ["not_set_up"]);
  assert.match(broken[0].message, /^fal-ai\/flux\/schnell: this server's fal price list does not read \(AGENT_FAL_PRICES is an object.*\), so the fal tool refuses its jobs unsent\.$/);
  const direct = falSaveWarnings({ fal: { models: { "fal-ai/flux/schnell": 0 } } }, { FAL_KEY: "fal-server-key-1" });
  assert.equal(direct.length, 1);
  assert.match(direct[0].message, /fal's list price for its input/);
  assert.deepEqual(falSaveWarnings({}, gateway), []);
});

test("a save warns of a fal tool held to its listed models (only_listed) that lists none: it makes no job, and the export is blocked; never a refusal", () => {
  for (const env of [{ AGENT_MODEL_BASE_URL: "https://gw.example" }, { FAL_KEY: "fal-server-key-1" }, {}]) {
    const none = falSaveWarnings({ fal: { only_listed: true } }, env);
    assert.deepEqual(none.map((w) => [w.field, w.reason]), [["definition.tool_settings.fal.only_listed", "not_an_option"]]);
    assert.match(none[0].message, /lists none \(definition\.tool_settings\.fal\.models\): every fal job is refused unsent, and the agent's package can't be exported while it grants fal\./);
  }
  assert.deepEqual(falSaveWarnings({ fal: { models: ["fal-ai/flux/schnell"], only_listed: true } }, { AGENT_MODEL_BASE_URL: "https://gw.example" }), [], "models listed: nothing to say");
  assert.deepEqual(falSaveWarnings({ fal: { permission: "ask" } }, { AGENT_MODEL_BASE_URL: "https://gw.example" }), [], "neither: nothing to say");
  assert.deepEqual(falSaveWarnings({ fal: { only_listed: true } }, { AGENT_MODEL_BASE_URL: "https://gw.example" }, ["bash"]), [], "fal not granted: its settings make no job anyway, and the export is not blocked");
  assert.equal(falSaveWarnings({ fal: { only_listed: true } }, { AGENT_MODEL_BASE_URL: "https://gw.example" }, ["bash", "fal"]).length, 1, "fal granted: warned");
});

test("bound on every harness from the claim's tool environment: its description names the agent's models at the operator's prices where set, else fal's, never the agent's", async () => {
  const work = mkdtempSync(join(tmpdir(), "fal-bind-"));
  const env = { AGENT_MODEL_BASE_URL: "https://gw.example", AGENT_FAL_PRICES: JSON.stringify({ "fal-ai/flux/schnell": 0.003 }) };
  layGatewayRunKey(env, held("https://gw.example"));
  // The shape before ({id: price}), its $0 read as the id alone; and a model the operator prices no job of.
  const host = { where: { root: work, work, ref: { id: "run-1" } }, env, install() {}, toolSettings: { fal: { models: { "fal-ai/flux/schnell": 0, "fal-ai/flux/dev": 0.025 } } } };
  const [tool] = await webHostTools(host, [FAL_TOOL], {});
  assert.equal(tool.name, FAL_TOOL);
  const { tools: [registration] } = await TOOLS.fal.bind(host);
  assert.match(registration.description, /fal-ai\/flux\/schnell \(\$0\.003\)/);
  assert.match(registration.description, /fal-ai\/flux\/dev \(fal's price for its input\)/);
  assert.doesNotMatch(registration.description, /\$0\.025|\$0[^.]/);
  assert.ok(!registration.description.includes(KEY));
});

test("POST /agents with the shape before and a $0 price: saved as written, never refused, the answer warning that the price is not used", { timeout: 120_000 }, async (t) => {
  withEnv(t, { AGENT_MODEL_BASE_URL: "https://gw.example", AGENT_FAL_PRICES: '{"fal-ai/flux/schnell": 0.003}' }, ["FAL_KEY"]);
  const { api } = await serve(t, { runner: false });
  const made = await api("POST", "/agents", { definition: { name: "Fal images", description: "Makes images.", instructions: "Make it.", harness: "pi", tools: ["read", "fal"], tool_settings: { fal: { models: { "fal-ai/flux/schnell": 0 } } }, learning: false } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const warned = (made.body.warnings ?? []).filter((w) => w.field === "definition.tool_settings.fal.models");
  assert.equal(warned.length, 1, JSON.stringify(made.body));
  assert.match(warned[0].message, /the prices written beside them are not used/);
  const listed = await api("POST", "/agents", { definition: { name: "Fal ids", description: "Makes images.", instructions: "Make it.", harness: "pi", tools: ["read", "fal"], tool_settings: { fal: { models: ["fal-ai/flux/schnell"] } }, learning: false } });
  assert.equal(listed.status, 201, JSON.stringify(listed.body));
  assert.deepEqual((listed.body.warnings ?? []).filter((w) => w.field === "definition.tool_settings.fal.models"), [], "ids alone, priced by the operator: no warning");
});

test("a gateway server whose operator prices do not read says at its start that every fal job is refused; one with none (fal's prices), one that holds them, or one on its own key, says nothing", () => {
  assert.equal(falStartWords({ AGENT_MODEL_BASE_URL: "https://gw.example" }), undefined, "no list: each job at fal's price");
  assert.match(falStartWords({ AGENT_MODEL_BASE_URL: "https://gw.example", AGENT_FAL_PRICES: "[]" }).line, /^fal: the operator's prices do not read \(AGENT_FAL_PRICES is an object/);
  assert.equal(falStartWords({ AGENT_MODEL_BASE_URL: "https://gw.example", AGENT_FAL_PRICES: '{"fal-ai/flux/schnell": 0.003}' }), undefined);
  assert.equal(falStartWords({ FAL_KEY: "fal-server-key-1" }), undefined, "direct: fal's own prices");
  assert.equal(falStartWords({}), undefined);
});

test("a run's process is started with the operator's fal prices, where the operator sets them", () => {
  const prices = '{"fal-ai/flux/schnell": 0.003}';
  assert.equal(forRun("AGENT_FAL_PRICES", prices), true);
  assert.equal(runEnv({ AGENT_MODEL_BASE_URL: "https://gw.example", AGENT_FAL_PRICES: prices, PATH: "/usr/bin" }).AGENT_FAL_PRICES, prices);
});

test("tool_settings.fal.only_listed: true on fal in an agent's own settings, nothing else, never the server's", () => {
  const issue = (value, layer = "agent") => settingsIssues(value, "t", layer).map((i) => [i.field, i.reason]);
  assert.deepEqual(issue({ fal: { models: ["fal-ai/flux/schnell"], only_listed: true } }), []);
  assert.deepEqual(issue({ fal: { models: ["fal-ai/flux/schnell"], only_listed: false } }), [["t.fal.only_listed", "not_an_option"]]);
  assert.deepEqual(issue({ fal: { models: ["fal-ai/flux/schnell"], only_listed: "yes" } }), [["t.fal.only_listed", "not_an_option"]]);
  assert.deepEqual(issue({ web_fetch: { only_listed: true } }), [["t.web_fetch.only_listed", "not_allowed"]]);
  assert.deepEqual(issue({ fal: { only_listed: true } }, "server"), [["t.fal.only_listed", "not_allowed"]]);
});
