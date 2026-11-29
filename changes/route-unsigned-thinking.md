---
packages: @parcha/agentrun-serve
kind: fix
---
A pi run on a model that serve's route translates (an OpenRouter model, a local Ollama model that reasons, Particle) no longer sends the model's earlier reasoning back as its own text. The translation streams thinking without a signature, and pi's session replayed each such block as an assistant text block, so on the next turn the model read its own reasoning as words it had said. Over a long tool loop that is many turns of its reasoning presented as its replies, which an Anthropic model on OpenRouter can refuse as duplicating its outputs. That thinking now goes back as thinking, and the translation drops it. Runs on Anthropic's own API or a gateway's Messages route keep their signed thinking as before.
