---
packages: @parcha/agentrun-harness-codex
kind: fix
---
Codex code mode: a host tool called while an older script is still open runs under its own script, named by Codex's log; where that cannot be told, the call is declined and the model is told which script to end first.
A code-mode host that goes silent now ends its script, not the run: app-server is started anew, the model is told the script did not finish and which of its calls are on record, and none is made again. A second silence in the same turn fails it, as before.
