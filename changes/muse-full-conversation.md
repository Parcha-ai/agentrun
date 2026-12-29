---
packages: @parcha/agentrun-harness-acp
kind: fix
---
A Muse Code session goes on when its conversation fills the model's context. Muse then asks for a summary of the conversation, and its model proxy refused that request, which ended the run with `model_request_refused`. The summary now goes to the model under the rules a step of the turn is held to, and is booked at its own usage. It is no answer of the turn: a run near its cap keeps its closing note and its room for the step that answers. A summary cut short, or stopped by the provider part way, is handed to Muse with no text, so Muse keeps its history instead of going on from half a summary.
