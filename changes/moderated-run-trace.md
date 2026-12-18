---
packages: @parcha/agentrun-serve
kind: fix
---
A run the model provider's content filter stopped now ends its GenAI trace's `invoke_agent` span with `error.type` `moderated`, the run's own error code, instead of `run-failed`. Before, a CLI harness's moderated run (claude-agent, codex, opencode) ended that span exactly as a run that failed on its own did, so an alert on failing runs paged on a user's content and could not leave those runs out. Every loop ends the span the same way: the adapter loop, a run in its own process, and the workflow, SDK and native loops. The span keeps its error status. An alert that counts failing runs from that span can add `!error.type:moderated` (or its tracing backend's equivalent) to leave out content-filter stops.
