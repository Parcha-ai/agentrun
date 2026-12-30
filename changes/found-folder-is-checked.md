---
packages: @parcha/agentrun-serve
kind: fix
---
When a run gets a new sandbox over a folder found on the runner's own disk, the note to the model now also says to check the files again before relying on them: the folder may be older than work done on another machine.
