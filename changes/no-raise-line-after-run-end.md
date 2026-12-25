---
packages: @parcha/agentrun-serve
kind: fix
---
A run paused at its cap and raised says "The cap was raised to $X; continue the task." only while nothing has ended it since that pause. After a person stopped the run, the message that opens it again is the only instruction. A runner that takes the run over reads the same from the journal.

When the session holds a message no model request has carried yet (the message or the first task, sent before the pause), the line reads "The cap was raised to $X; go on from the last message." A message sent to a run a person stopped at its cap now waits for the raise, then starts the turn by itself, with no line.
