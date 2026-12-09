---
packages: @parcha/agentrun-serve, @parcha/agentrun-workflow-ui, @parcha/agentrun-client
kind: feature
---
Each decision provider in `GET /v2/capabilities` that lists `models` can now include `closed: true`, meaning those are the only models it takes. Parallel sends it on either route. Jev and openrouter leave it out, because their lists are suggestions. The node form's model picker uses `closed` to decide whether a node may name a model off the list, instead of its own built-in list of providers. For a server that doesn't send `closed`, the picker treats parallel as closed, as before. The mark is now `decisions/5`. Upgrading: a client that validated `workflows.decisions` against `decisions/4` will refuse the new `closed` field.
