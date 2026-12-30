---
packages: @parcha/agentrun-serve
kind: fix
---
`run.ended` is sent for a run that ended. A run that goes on in the moment its turn ended is told by its next end alone, to webhooks, to Slack and to the run that started it; nor is its computer told as released. A run stopped before its first turn reads `input_required`, with `pending` of kind `stopped`, once a runner took the stop, and is told so by `run.needs_input`; it read `queued`.
