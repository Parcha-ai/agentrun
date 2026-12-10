---
packages: @parcha/agentrun-harness-codex
kind: fix
---
On Codex, a model request sent again after its stream was cut mid-answer is now the request that was sent before the cut, and the turn says the retried answer once. Codex adds each item of an answer to its history as soon as the item completes, so the retry it sent ended on the cut answer's reasoning and message. A provider that takes no prefill refuses that with a 400. For example, Vertex Gemini through a LiteLLM gateway answers "Requests ending with a model turn are not supported", and the run failed. A provider that accepts it answered after the cut message, so the turn's answer held the cut message and the retried one both.
- The session's model proxy now drops the model's items at the end of a request's input. It reads past developer and system messages and the code-mode carrier, which stay. A request that ends on a user message or a tool's output is sent as before.
- When Codex reports a cut stream it will retry, the harness takes back the messages the cut answer said and nothing earlier: an earlier answer of the same turn keeps its words, even when only a script that printed came after it. So the session's transcript and the turn's answer hold the retried answer alone. An answer cut at its output limit still ends the turn with its text kept. Text deltas already streamed live are not taken back.
