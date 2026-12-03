// A paid step made on the run's own model key (`onModelKey`: a fal job sent through the model gateway on the run's
// model_key) is admitted, held and settled as any paid step is, and its runner.request says so (`on_model_key`): the
// gateway bills that key itself, so the run's usage can tell this charge from one this server's own keys ran up.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RUNNER_RECORDS } from "@parcha/agentrun-kernel";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import * as cap from "../dist/kernel/cap/index.js";

const MODEL = { id: "m", api: "openai", price: { input: 1, output: 0 }, outputCeiling: 100, chargedBy: "openai" };
const capOf = (store, capUsd) => cap.runCap({ sessions: store, capUsd: () => capUsd, modelOf: (id) => (id === MODEL.id ? MODEL : undefined) });

test("a paid step on the run's model key says so on its runner.request, and a step of the server's own says nothing", async () => {
  const store = memorySessionStore();
  const tools = await capOf(store, 5).tools(await store.open(cap.TOOL_SESSION));
  await tools.admit({ id: "fal#1", name: "fal fal-ai/flux/schnell", holdUsd: 0.003, basis: "the agent's price for the model", call: "c1", chargedBy: "fal", tool: "fal", onModelKey: true });
  await tools.settle("fal#1", 0.003);
  await tools.admit({ id: "monid#1", name: "monid:a/b", holdUsd: 0.01, basis: "its price", call: "c2", chargedBy: "monid" });
  await tools.settle("monid#1", 0.01);
  const requests = (await store.read(cap.TOOL_SESSION)).filter((r) => r.kind === RUNNER_RECORDS.request).map((r) => r.data);
  assert.deepEqual(requests.map((d) => [d.charged_by, d.tool ?? null, d.on_model_key ?? null]), [["fal", "fal", true], ["monid", null, null]]);
  assert.ok(!("on_model_key" in requests[1]), "absent, never false");
});

test("the cap judges a step on the run's model key like any other: past the cap it is refused unsent", async () => {
  const store = memorySessionStore();
  const tools = await capOf(store, 0.002).tools(await store.open(cap.TOOL_SESSION));
  const refused = await tools.admit({ id: "fal#1", name: "fal fal-ai/flux/schnell", holdUsd: 0.003, basis: "the agent's price for the model", call: "c1", chargedBy: "fal", tool: "fal", onModelKey: true }).then(() => undefined, (error) => error);
  assert.ok(refused instanceof cap.CapRefused, `refused at the cap: ${refused ?? "admitted"}`);
});
