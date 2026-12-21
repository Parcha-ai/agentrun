---
packages: @parcha/agentrun-harness-acp
kind: fix
---
ACP now uses the shared session controller with no change in behaviour. It still asks the agent to cancel before halting a turn, and only the first caller waits for the harness to close.
