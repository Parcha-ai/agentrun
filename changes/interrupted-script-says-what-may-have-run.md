---
packages: @parcha/agentrun-serve
kind: fix
---
On Pi, a script, `tools_call` or learned workflow that was interrupted says in plain words that it has no result and that a call it had started may have taken effect, so the agent checks before it runs it again.
