// A run's start takes `cap_pricing: "expected"` (cappricing/1): its cap prices its model requests at what their cache is
// expected to make them cost (adapter-pi-cap-expected.test.mjs). The start takes the field only as "expected", keeps it
// in its launch and serves it on the run read; capabilities and the document say the server takes it; the launch reads
// it back and a run whose launch says it builds its cap with it. No key, no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, serve, whenFree } from "./support.mjs";

const { readLaunchBody, launchBody } = await import("../dist/run-launch.js");

test("the launch keeps cap_pricing expected and reads it back; any other value reads as none", () => {
  const base = { input: { content: "hi" }, title: "hi", place: { mode: "runner" } };
  assert.equal(readLaunchBody(launchBody({ ...base, capPricing: "expected" })).capPricing, "expected");
  assert.equal(readLaunchBody(launchBody(base)).capPricing, undefined);
  assert.equal(readLaunchBody({ ...launchBody(base), cap_pricing: "worst" }).capPricing, undefined, "a hand-written value is not taken");
});

test("the start takes cap_pricing only as expected (422 not_an_option otherwise), keeps it and serves it on the run read; capabilities and the document say the server takes it", { timeout: 60_000 }, async (t) => {
  const { api } = await serve(t);
  assert.equal((await whenFree(() => api("POST", "/agents", agent("priced")))).status, 201);
  for (const cap_pricing of ["worst", "strict", true, null]) {
    const sent = await api("POST", "/agents/priced/runs", { input: { content: "hi" }, cap_pricing });
    assert.equal(sent.status, 422, JSON.stringify([cap_pricing, sent.body]));
    assert.deepEqual(sent.body.error.fields.map((field) => [field.field, field.reason]), [["cap_pricing", "not_an_option"]]);
  }
  const expected = await api("POST", "/agents/priced/runs", { input: { content: "hi" }, max_cost_usd: 1, cap_pricing: "expected" });
  assert.equal(expected.status, 202, JSON.stringify(expected.body));
  assert.equal((await api("GET", `/runs/${expected.body.run_id}`)).body.cap_pricing, "expected");
  const plain = await api("POST", "/agents/priced/runs", { input: { content: "hi" } });
  assert.equal(plain.status, 202, JSON.stringify(plain.body));
  assert.equal("cap_pricing" in (await api("GET", `/runs/${plain.body.run_id}`)).body, false, "absent when the start gave none");
  assert.equal((await api("GET", "/capabilities")).body.budgets?.cap_pricing, true, "capabilities say it");
  const doc = (await api("GET", "/openapi.json")).body;
  assert.deepEqual(doc.components.schemas.RunCreate.properties.cap_pricing?.enum, ["expected"]);
  assert.equal(doc.components.schemas.RunCreate.properties.cap_pricing?.["x-agentrun-serve"], "cappricing/1");
  assert.ok(doc.components.schemas.RunCreateInline.properties.cap_pricing, "POST /runs takes it too");
  assert.deepEqual(doc.components.schemas.Run.properties.cap_pricing?.enum, ["expected"]);
  assert.equal(doc.components.schemas.Capabilities.properties.budgets.properties.cap_pricing?.type, "boolean");
});
