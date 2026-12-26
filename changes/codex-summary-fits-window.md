---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-codex
kind: fix
---
On a model Codex runs in its code mode, the request for a conversation's summary stays inside the context window: the longest results since the model's last answer are shortened in that one request, each with the usual line that says so. Every other request is sent as before.
