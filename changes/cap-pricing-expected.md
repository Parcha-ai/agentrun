---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel, @parcha/agentrun-harness-claude, @parcha/agentrun-harness-codex, @parcha/agentrun-client, @parcha/agentrun
kind: feature
---
A run's start takes `cap_pricing: "expected"` (POST /agents/{agent_id}/runs and POST /runs, `capabilities.budgets.cap_pricing`, cappricing/1). It is for a host that bills a run no more than its cap and absorbs a cache miss. With it, the run's cap prices each model request at what its provider's cache is expected to make it cost, not at its worst case. A long run then uses its cap: today it stops while a large share of its cap is left, because its next step's whole input is priced uncached.
- Which tokens count as cached: the model proxy keeps, by model, the session's last request whose answer reported its usage, with its cache read and write, and when it was read. A later request that carries all of it, answered under 4 minutes before (`CACHE_WARM_MS`), is expected to read from the cache:
  - on Messages (claude-agent, and pi on Anthropic): what the earlier request read and wrote;
  - on Responses (codex, and pi on OpenAI): the earlier request's whole input, in OpenAI's 128-token steps, from 1,024 tokens.
  Those tokens are priced at the model's cache-read rate and the rest as before, at the dearer of the input and cache-write rates. The tier is still read from the whole input. A step is admitted, its output clamped, its wrap-up note judged and the host's keep-back sized on that price.
- A miss costs more than the request was admitted at, so the run's booked spend can pass `max_cost_usd`, by at most what the steps in flight at the cap missed. The run is not failed for that. Its next model request is refused for room and parks the run for a raise (`spend_cap_reached`, `pending.kind` budget), and a turn that ended with its answer past the cap ends as it ended. A paid tool call settled above its hold still stops the run, as before.
- A request cut with no usage is booked at its hold, now its expected price.
- Unchanged without the field: every model request is priced at its worst case and no run books past its cap. A workflow's steps, a decision and the start check keep the worst case either way.
- The run read serves `cap_pricing` when the start gave it. Any other value is 422 `not_an_option` at `cap_pricing`.
- Kernel: `ModelCapRequest.cachedInputTokens`, `BeforeRequestOptions.capPricing`, `RunCapOptions.capPricing`, `ProviderPolicy.cachedAfter`, `ProxyRequest.inputTokensCached`, `ModelRequest.inputTokensCached`, `ModelProxyOptions.now`, `BilledRequest.cacheRead`, `cacheWrite` and `at`, `messagesCachedAfter`, `responsesCachedAfter` and `CACHE_WARM_MS` are new. `Pricing` takes an optional third argument, the cached tokens, and `requestPrice` an optional fourth.
