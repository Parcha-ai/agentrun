---
packages: @parcha/agentrun
kind: fix
---
In `agentrun claude`, pressing Esc while the run wakes or reconnects stops the oldest waiting message before it is sent. The terminal confirms that the message was not sent. Each additional Esc stops one more waiting message.
