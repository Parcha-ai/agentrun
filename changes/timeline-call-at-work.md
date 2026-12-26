---
packages: @parcha/agentrun-serve
kind: feature
---
A shell command or a script that is still at work now reads "Running `npm test`" (or "Running a script") on a run's timeline, and "Ran `npm test`" once its result is in or it was cut off. It read "Ran" from its start, which a command of several minutes made look finished. The row keeps its id and its place.
