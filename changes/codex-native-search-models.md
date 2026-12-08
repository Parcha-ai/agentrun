---
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-codex, @parcha/agentrun-kernel
kind: fix
---
Codex's own web search (web_search picked `native` on codex) now either works or is refused in words, model by model. With search on, the pinned Codex (0.164) offers it in a different shape depending on the model.
- A classic model in Codex's catalog (gpt-5.5) sends `search_content_types: ["text", "image"]` beside the recorded live search. The session's proxy refused that with a 403, so every request of such a run failed. The proxy now passes this shape too, as Codex sends it, and books each search as before.
- A model Codex runs in code mode (gpt-6.1-sol, gpt-6-luna, gpt-6-sol, gpt-6-astra, gpt-5.6-*) gets no web search from Codex at all, so a run picked native had no search and the host's web_search was taken away from it. Such a model's web_search now resolves `unavailable: no native search for codex on <model>`, and capabilities say why. On auto nothing changes: the server's provider searches.
- A model Codex doesn't list (gpt-6.1-terra, gpt-6.2-sol, gpt-6.2-astra) keeps native search as before.
- `AdapterFacts.webSearchOff(model)` is new: why a harness's own search isn't offered on a model. Codex's says so for its code-mode models.
