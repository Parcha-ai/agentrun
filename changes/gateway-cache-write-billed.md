---
packages: @parcha/agentrun-serve
kind: fix
---
A request on the model gateway's Responses wire (`AGENT_MODEL_BASE_URL`, a model such as gpt-6-sol) is now priced as the gateway bills it. LiteLLM bills an answer's uncached input as cache writes, at the model's cache-write price, but the usage it streams back reports no writes, so serve priced those tokens at the plain input price. On a cold request that read about 18% under the gateway's bill: 66,787 uncached, 61,700 cache-read and 206 output tokens on gpt-6-sol came to $0.14797, where the gateway charged $0.1813645.
- Where the answer reports no cache writes and the model's cache-write price is above its input price (gpt-6-sol: $2.50 against $2, and $5 against $4 past 272K), its uncached input is priced at the cache-write price. That covers a harness's request (codex, opencode), a pi run's, and pi-ai's own figure for a gateway answer. The witness now prices at $0.1813675.
- Nothing else changes. A model whose cache write costs no more than input (gpt-5.5), a Claude model on Messages (its usage reports its writes), an answer that reports its writes, a figure the gateway states itself (`x-litellm-response-cost`), and every route off the gateway all price as before.
