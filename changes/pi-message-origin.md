---
packages: @parcha/agentrun, @parcha/agentrun-serve
kind: fix
---
`agentrun pi` shows trigger and server messages as dim notices. When a run continues and ends or pauses again between terminal reads, a line above the new answer explains why it appeared.
