---
packages: @parcha/agentrun, @parcha/agentrun-serve, @parcha/agentrun-harness-claude
kind: fix
---
A Claude Code sub-agent on a computer is told that it works in `/workspace`, as its run is, and is told of a new computer as its run is. Where the computer's user can make that path, the working directory its environment names leads to the same folder in shell commands too, as it does for the file tools.
