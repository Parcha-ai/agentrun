---
packages: @parcha/agentrun
kind: fix
---
`agentrun runs read-file RUN_ID PATH` now takes the full path an agent gives for a file it wrote: `/workspace/a/b.txt` reads `a/b.txt`. Any other path that starts with a slash is still refused, and the message now says that the path is taken from the run's work folder, as `agentrun runs files RUN_ID` lists it.
