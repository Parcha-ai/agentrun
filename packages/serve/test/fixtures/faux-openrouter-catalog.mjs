// Under --faux only: OpenRouter's Decisions API with a catalog of its own, for a test in the same process.
// - The catalog (GET /v1/models?output_modalities=decisions) lists `priced/one` at a price and `free/zero` at $0. Any
//   other model is listed with no price.
// - globalThis.__fauxCatalogDown makes the catalog unreadable (503).
// - Every decision asked (POST .../systemone) is counted on globalThis.__fauxDecisionsSent and answered yes.
const CATALOG = {
  data: [
    { id: "priced/one", pricing: { prompt: "0.000001", completion: "0.000002", request: "0", image: "0" }, top_provider: { max_completion_tokens: 1000 } },
    { id: "free/zero", pricing: { prompt: "0", completion: "0", request: "0", image: "0" }, top_provider: { max_completion_tokens: 1000 } },
  ],
};

export default async function fauxOpenRouterCatalog(url, init = {}) {
  const at = new URL(String(url));
  if (at.pathname.endsWith("/v1/models")) {
    if (globalThis.__fauxCatalogDown) return new Response(JSON.stringify({ error: { message: "down" } }), { status: 503, headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify(CATALOG), { status: 200, headers: { "content-type": "application/json" } });
  }
  globalThis.__fauxDecisionsSent = (globalThis.__fauxDecisionsSent ?? 0) + 1;
  const body = JSON.parse(typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body));
  const answers = Object.fromEntries(Object.keys(body.questions ?? {}).map((id) => [id, { type: "noul", noul: 0.9 }]));
  return new Response(JSON.stringify({ id: "gen-catalog", model: body.model, answers, usage: { input_tokens: 10, output_tokens: 0, cost: 0.000001 } }), { status: 200, headers: { "content-type": "application/json" } });
}
