---
packages: @parcha/agentrun-serve
kind: feature
---
On Linux, a runner can now group terminals of one pane on its assigned account with `agentrun-jail pane --terminal-session ID` and `--pane-uid UID`. Closing one terminal cleans up its own processes and leaves the other conversations running.
