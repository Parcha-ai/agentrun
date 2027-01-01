---
packages: @parcha/agentrun-serve
kind: fix
---
On a run's timeline in the console, a tool call that a stop or a cancel of the run cut off reads "Stopped". Any other cut call reads "Interrupted", which names no cause; a call recorded without the stop mark reads so too.
