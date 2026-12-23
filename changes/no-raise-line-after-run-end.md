---
packages: @parcha/agentrun-serve
kind: fix
---
A run paused at its cap and raised says "The cap was raised to $X; continue the task." only while nothing has ended it since that pause. After a person stopped the run, the message that opens it again is the only instruction. A runner that takes the run over reads the same from the journal.
