---
packages: @parcha/agentrun
kind: fix
---
`agentrun claude` no longer reports a refusal while a paused run wakes. When a message elsewhere wakes the run, the terminal retries until the session is ready.
