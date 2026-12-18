---
packages: @parcha/agentrun-serve
kind: feature
---
`AGENT_MODEL_GATEWAY_CACHE_WRITES=uncached` tells serve that its model gateway (`AGENT_MODEL_BASE_URL`) bills an answer's uncached input as cache writes on OpenAI's Responses API. A LiteLLM proxy whose deployments set `cache_creation_input_token_cost` does this, but the usage it streams back reports no writes, so serve priced those tokens at the plain input price. On a cold request that read about 18% under the gateway's bill: 66,787 uncached, 61,700 cache-read and 206 output tokens on gpt-6-sol came to $0.14797, where the gateway charged $0.1813645.
- With the setting, a gateway Responses answer that reports no cache writes has its uncached input priced at the model's cache-write price, wherever that is above its input price (gpt-6-sol: $2.50 against $2, and $5 against $4 past 272K). That covers a harness's request (codex, opencode), a pi run's, and pi-ai's own figure for a gateway answer. The witness then prices at $0.1813675. A runner carries the setting as it carries the gateway's other settings.
- Unset, or set to any other value, nothing changes. Nothing changes either for a model whose cache write costs no more than input (gpt-5.5), a Claude model on Messages, an answer that reports its writes, a figure the gateway states itself (`x-litellm-response-cost`), or any route off the gateway.
