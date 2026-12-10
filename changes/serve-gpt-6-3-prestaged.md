---
packages: @parcha/agentrun-serve
kind: feature
---
serve lists gpt-6.3-sol and gpt-6.3-astra in its model catalog ahead of OpenAI's launch, on OpenAI's key (`openai/gpt-6.3-sol`), on OpenRouter's (`openrouter/openai/gpt-6.3-sol`) and through the model gateway (bare or as `agent-model/<id>`), so a gateway that starts serving either has a price for it and a capped run on it is not refused at launch ("has no price here"). OpenAI has published no price yet: each takes its GPT-6.2 sibling's price, context window and output ceiling (Sol $2 in, $10 out per million tokens; Astra $8 in, $40 out; higher above 272k input tokens) until it does. Neither is offered in the Model picker before launch.
