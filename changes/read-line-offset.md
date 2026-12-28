---
packages: @parcha/agentrun-kernel, @parcha/agentrun-serve
kind: fix
---
When a file read is cut to fit a result limit, it keeps whole lines when possible and gives the next line number to use as `offset`.
