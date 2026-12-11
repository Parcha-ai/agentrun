---
packages: @parcha/agentrun-serve
kind: feature
---
serve lists gpt-6.3-astra and gpt-6.3-sol in its model catalog, on OpenAI's key (`openai/gpt-6.3-astra`), on OpenRouter's (`openrouter/openai/gpt-6.3-astra`) and through the model gateway (bare or as `agent-model/<id>`), so a gateway serving either has a price for it and a capped run on it is not refused ("has no price here"). Astra is priced at OpenAI's published list ($8 in, $40 out, $0.40 cached read and $10 cache write per million tokens; $16, $60, $0.80 and $20 above 272k input tokens) and offered in the Model picker on OpenAI's key. Sol, which OpenAI has not launched, takes GPT-6.2 Sol's price, window and output ceiling and is not offered; neither is offered on OpenRouter's key until OpenRouter lists it.
