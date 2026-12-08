---
packages: repo
kind: ci
---
The model freshness job (`.github/workflows/model-freshness.yml`) runs every day instead of every week. Its first source is now OpenRouter's public model list, read with no key. For the vendors serve's catalog covers, the issue lists each chat model OpenRouter listed in the last 8 days that the pinned pi-ai catalog lacks under any spelling of its id. It also lists each catalog model OpenRouter prices otherwise, with both prices per 1M tokens and a link to the model's page.

The vendor cross-check adds Meta, Groq, Cerebras, Fireworks and Baseten, each read from its own models list with the repository secret `MODEL_FRESHNESS_META_API_KEY`, `MODEL_FRESHNESS_GROQ_API_KEY`, `MODEL_FRESHNESS_CEREBRAS_API_KEY`, `MODEL_FRESHNESS_FIREWORKS_API_KEY` or `MODEL_FRESHNESS_BASETEN_API_KEY`. A vendor is compared with pi-ai's provider for it. If pi-ai has none, it is compared with the gateway's routes to it when a gateway is configured, and otherwise only counted.

OpenRouter's answer is read in the job with no secrets, next to npm's latest pi-ai. It is checked twice: there, and again in the job that writes the issue. A malformed answer is refused whole, and a failed read keeps the issue open with the failure.
