---
packages: @parcha/agentrun-serve
kind: fix
---
gpt-6.2-sol and gpt-6.2-astra are priced: through the model gateway (bare or as `agent-model/<id>`), on OpenAI's key (`openai/gpt-6.2-sol`) and on OpenRouter's (`openrouter/openai/gpt-6.2-sol`), at OpenAI's list price (Sol $2 in, $10 out per million tokens; Astra $8 in, $40 out; higher above 272k input tokens). Before this fix a capped run on either was refused at launch ("has no price here"). serve lists them itself until the pi-ai it installs does.
