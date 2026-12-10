---
packages: @parcha/agentrun-serve
kind: fix
---
The runner reports a run's end when the final write lands before its in-flight lease renewal is refused, even if the renewal's reply arrives first.
