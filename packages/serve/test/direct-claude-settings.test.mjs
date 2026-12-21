// A Claude model on a direct Anthropic key: pi's session takes the catalog's settings for it (whether it reasons, its
// window, its output ceiling, its levels, and adaptive thinking where the model takes no token budget). Read from the
// request pi-ai builds, which is never sent. No network, no provider key.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createModels } from "@earendil-works/pi-ai";
import { sessionProvider } from "../dist/port-models.js";
import { routeOf } from "../dist/runner/model-route.js";

const DIRECT = { ANTHROPIC_API_KEY: `not-a-secret-${"anthropic"}` };

/** The request pi's session on `id` sends at thinking `level` (none: pi's off), with the model it is built for. */
async function request(id, level) {
  const route = await routeOf(`anthropic/${id}`, DIRECT);
  const models = createModels();
  models.setProvider(sessionProvider(route.provider.api, { url: "https://direct-claude.invalid", key: "unsent" }, route.model, { provider: "p", keyName: "KEY", like: route.like, reasoning: false }));
  const model = models.getModel("p", route.model);
  let body;
  const onPayload = (payload) => { body = payload; throw new Error("built, never sent"); };
  await models.completeSimple(model, { messages: [{ role: "user", content: "hi", timestamp: 0 }] }, { ...(level ? { reasoning: level } : {}), onPayload }).catch(() => undefined);
  return { body, model, route };
}

test("an adaptive Claude model on a direct key asks its level as an effort, up to its own output ceiling", async () => {
  for (const id of ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]) {
    for (const level of ["low", "high"]) {
      const { body, route } = await request(id, level);
      assert.equal(body.thinking?.type, "adaptive", `${id} ${level}`);
      assert.equal(body.thinking.budget_tokens, undefined, `${id} ${level}: no token budget`);
      assert.deepEqual(body.output_config, { effort: level }, `${id} ${level}`);
      assert.equal(route.outputCeiling, 128_000, `${id}: the ceiling the cap already bounds it at`);
      // pi asks no more than its window has left, and Haiku 5.5's is held under its first price tier.
      if (id === "claude-haiku-5-5") assert.ok(body.max_tokens > 64_000 && body.max_tokens < route.like.contextWindow, `${id}: ${body.max_tokens}`);
      else assert.equal(body.max_tokens, 128_000, id);
    }
  }
});

test("a budgeted Claude model on a direct key sends its level as a thinking budget, and none when off", async () => {
  const high = await request("claude-haiku-4-5", "high");
  assert.equal(high.body.thinking?.type, "enabled");
  assert.ok(high.body.thinking.budget_tokens > 0);
  assert.equal(high.body.output_config, undefined);
  assert.equal(high.body.max_tokens, 64_000);
  assert.equal((await request("claude-haiku-4-5")).body.thinking?.type, "disabled");
});

test("a Claude model on a direct key keeps its catalog window, under its first price tier", async () => {
  assert.equal((await request("claude-opus-5-5")).model.contextWindow, 1_000_000);
  assert.equal((await request("claude-haiku-4-5")).model.contextWindow, 200_000);
  const haiku = await request("claude-haiku-5-5");
  const [first] = haiku.route.cost.tiers;
  assert.equal(haiku.model.contextWindow, first.inputTokensAbove);
});
