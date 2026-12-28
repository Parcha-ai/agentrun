---
packages: @parcha/agentrun
kind: fix
---
`agentrun claude` no longer closes when a large picture is pasted. A message with a picture or a file is refused in words in the terminal, whatever the run is doing, and so is a text too large for the run's connection. Neither is sent, and neither wakes a paused run.
