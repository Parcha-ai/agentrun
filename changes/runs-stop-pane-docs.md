---
packages: @parcha/agentrun, @parcha/agentrun-serve, @parcha/agentrun-client
kind: docs
---
`agentrun runs stop`, the client's `stopRun` and the API reference now say that a stop ends a TUI pane's run (`agentrun claude`, `codex`, `pi` or `agy`) for good. A pane takes no messages, so its run ends `cancelled`, whether a turn was running or not. Before, the help said only "End the current turn", which is what a stop does to every other run.
