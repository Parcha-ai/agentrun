---
packages: @parcha/agentrun-serve
kind: fix
---
A pi run that fails because its input fills its model's context window ("Not sent: the input fills … context window …") now ends as a limit of its own: its run error's `details.reason` is `limit` and its `run_ended` line says `cause=limit`, not `model_error`. No provider was asked, because the request was never sent. The refused answer carries a mark (`refusal: "context_window"`) that the runner reads, never the words. A caller that treated `model_error` as the provider's fault no longer sees one for these runs.
