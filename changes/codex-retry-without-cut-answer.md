---
packages: @parcha/agentrun-harness-codex
kind: fix
---
On Codex, a model request sent again after its stream was cut mid-answer no longer ends on that answer's reasoning or message. Codex keeps each item of an answer in its history as the item completes, so its retry ended on the model's own turn. A provider that takes no prefill refuses that with a 400: on Vertex Gemini through a LiteLLM gateway, "Requests ending with a model turn are not supported", and the run failed. The session's model proxy now drops the model's items at the end of a request's input (reading past developer and system messages and the code-mode carrier, which stay), so the retry asks the cut answer again on every provider. A request that ends on a user message or a tool's output is sent as before.
