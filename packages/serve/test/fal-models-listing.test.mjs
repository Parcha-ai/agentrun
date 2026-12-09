// GET /v2/settings/fal/models: the fal models an agent can pick, priced models alone. A user never sets a model's price:
// on the model gateway the listing is fal's catalog of models serve can price from their input, each job priced when it
// runs, with the operator's price list (AGENT_FAL_PRICES) where one is set.
import assert from "node:assert/strict";
import { test } from "node:test";
import { serve, withEnv } from "./support.mjs";

/** Stubs fal's catalog in this process: every read of api.fal.ai answers `models`, and is counted. */
function fakeCatalog(t, models) {
  const real = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith("https://api.fal.ai/")) {
      asked.push(String(url));
      return new Response(JSON.stringify({ models, has_more: false }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return real(url, init);
  };
  t.after(() => { globalThis.fetch = real; });
  return asked;
}

const entry = (endpoint_id, category) => ({ endpoint_id, metadata: { display_name: endpoint_id, category, kind: "inference" } });

test("on the model gateway the listing is fal's catalog of models serve can price, the operator's prices on the models it names", { timeout: 120_000 }, async (t) => {
  withEnv(t, { AGENT_MODEL_BASE_URL: "https://gw.example", AGENT_FAL_PRICES: '{"fal-ai/flux/schnell": 0.003, "fal-ai/recraft/v3/text-to-image": 0.04}' }, ["FAL_KEY"]);
  const asked = fakeCatalog(t, [entry("fal-ai/flux/schnell", "text-to-image"), entry("fal-ai/brand-new/model", "text-to-image"), entry("fal-ai/veo3.1/new-ultra", "text-to-video")]);
  const { api } = await serve(t, { runner: false });
  const listed = await api("GET", "/settings/fal/models?q=a");
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.equal(listed.body.route, "gateway");
  assert.deepEqual(listed.body.models.map((model) => [model.id, model.price_usd]), [["fal-ai/flux/schnell", 0.003], ["fal-ai/brand-new/model", undefined], ["fal-ai/recraft/v3/text-to-image", 0.04]]);
  assert.equal(asked.length, 1, "fal's public catalog, read once");
});
