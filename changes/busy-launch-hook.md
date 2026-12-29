---
packages: @parcha/agentrun-serve
kind: fix
---
A launch hook that answers 429 on the last try leaves the trigger's failure streak unchanged. The firing still fails and sends `trigger.failed` with `auto_paused: false`.
