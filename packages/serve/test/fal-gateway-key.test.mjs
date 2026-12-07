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
import { FAL_TOOL } from "../dist/fal-gateway.js";
import { TOOLS, toolsView } from "../dist/tools.js";
import { isAskable, isHostTool, isTableTool, isWebHostTool, replayOf } from "../dist/tool-list.js";
import { canonicalToolSettings, settingsIssues } from "../dist/tool-plane.js";
import { webHostTools } from "../dist/runner/adapter-run-spec.js";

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

test("an agent's fal models: its own setting, each an exact fal model id at a price per job", () => {
  const good = { fal: { models: { "fal-ai/flux/schnell": 0.003, "bytedance/seedance-2.0/image-to-video": 1.2, "fal-ai/kling-video/v2.1/standard/text-to-video": 0.28 } } };
  assert.deepEqual(settingsIssues(good, "definition.tool_settings", "agent"), []);
  assert.deepEqual(settingsIssues({ fal: { models: { "fal-ai/flux/schnell": 0 } } }, "", "agent"), [], "a free model may be listed");
  const issue = (value, layer = "agent") => settingsIssues(value, "t", layer);
  assert.equal(issue(good, "server")[0]?.reason, "not_allowed", "never the server's: the price list travels with the agent");
  assert.equal(issue({ web_save: { models: { "fal-ai/flux/schnell": 0.003 } } })[0]?.reason, "not_allowed", "on fal only");
  for (const bad of [{}, [], "x", { "fal-ai/flux/schnell": -1 }, { "fal-ai/flux/schnell": "0.003" }, { "fal-ai/flux/schnell": Number.NaN }, { "fal-ai/flux/schnell": 1e6 }, { "fal-ai/flux/schnell%2F..%2Fdev": 0.003 }, { "fal-ai/flux/../dev": 0.003 }, { "fal-ai/flux/schnell/": 0.003 }, { "fal-ai": 0.003 }, { "fal-ai/flux/requests/x": 0.003 }]) {
    assert.ok(issue({ fal: { models: bad } }).length > 0, `refused: ${JSON.stringify(bad)}`);
  }
  const kept = canonicalToolSettings({ fal: { permission: "allow", models: { "fal-ai/z": 1, "fal-ai/a": 2 } } });
  assert.deepEqual(kept, { fal: { models: { "fal-ai/a": 2, "fal-ai/z": 1 }, permission: "allow" } }, "kept, in one form");
});

test("bound on every harness from the claim's tool environment: its description names the agent's models and prices", async () => {
  const work = mkdtempSync(join(tmpdir(), "fal-bind-"));
  const env = { AGENT_MODEL_BASE_URL: "https://gw.example" };
  layGatewayRunKey(env, held("https://gw.example"));
  const host = { where: { root: work, work, ref: { id: "run-1" } }, env, install() {}, toolSettings: { fal: { models: { "fal-ai/flux/schnell": 0.003 } } } };
  const [tool] = await webHostTools(host, [FAL_TOOL], {});
  assert.equal(tool.name, FAL_TOOL);
  const { tools: [registration] } = await TOOLS.fal.bind(host);
  assert.match(registration.description, /fal-ai\/flux\/schnell/);
  assert.match(registration.description, /\$0\.003/);
  assert.ok(!registration.description.includes(KEY));
});
