---
packages: @parcha/agentrun-serve
kind: fix
---
A pi run on particle-1 through OpenRouter (`openrouter/particle-ai/particle-1`) is handed its earlier reasoning back on each turn of a tool loop, in OpenRouter's `reasoning` field, as a run on Particle's own API is handed `reasoning_content`. Since 0.1.0-beta.71 the translated route dropped every OpenRouter model's earlier thinking, so particle-1 began each step of a loop without the reasoning that led to its last call, and on a long tool loop wrote more and called more to rebuild it. Its tools-as-text turns keep their reasoning too. A model whose reasoning OpenRouter signs or encrypts (Anthropic's, OpenAI's, Gemini's, xAI's) is still handed none of it, since the translation holds only the redacted text, not the `reasoning_details` such a model needs unmodified.
