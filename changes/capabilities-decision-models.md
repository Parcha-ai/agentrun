---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
`GET /v2/capabilities` lists the models a decision node may name, as `models` on each provider in `workflows.decisions.providers`. The addition is additive under a new mark, `decisions/4`; a client that validates against `decisions/3` refuses the new field.
- `parallel`: one model per mode (`parallel-fast`), on either route. These are the only models it takes.
- `jev`: `jev-latest`, the version AgentRun pins, and `jev-preview`, on TypeSafe's route and the gateway's. On OpenRouter's route, which names Jev differently, there are none. With `AGENTRUN_JEV_ROUTE` set, `jev-1.16.0` is the only one, and the list is closed.
- `openrouter`: the Decisions models in OpenRouter's public catalog, read at runtime. The server starts that read when it starts, and an answer never waits on it: `models` is absent until a read succeeds, and a failed read is tried again on the next answer.

A provider that doesn't run on the server lists no models. The `jev` and `openrouter` lists are suggestions: a node may still name any model the provider takes.
