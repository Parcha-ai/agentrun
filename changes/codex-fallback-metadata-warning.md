---
packages: @parcha/agentrun-serve
kind: feature
---
Saving a codex agent whose model codex's own catalog has no metadata for now warns, with reason `fallback_metadata`. That covers the model the agent names, or the one this server would run it on when it names none. The warning applies to a model pi-ai's catalog lists only under vendors other than OpenAI, such as a gateway's Claude model, matched by the whole id as well as its last segment (`google/gemma-3-27b-it`, `openrouter/google/gemma-3-27b-it`). Codex still runs it, on fallback metadata, "which can degrade performance and cause issues" in codex's own words. The save still succeeds and no run is refused. A model id pi-ai does not list, such as a gateway's own alias, gets no warning. The warning's `fix` names `definition.model`, and also `AGENT_MODEL_CODEX` when the server's default chose the model.

`agentrun runner --check` now also compares each model's price (`AGENT_MODEL_PRICE`, `AGENT_MODEL_FAST_PRICE`, `AGENT_MODEL_STRONG_PRICE`, `AGENT_MODEL_CODEX_PRICE`) that the server holds: a runner prices its runs from its own environment, so one without the server's price would bill and cap them at another.
