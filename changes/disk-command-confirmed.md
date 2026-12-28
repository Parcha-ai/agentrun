---
packages: @parcha/agentrun-serve
kind: fix
---
A command run at the disk counts as done only when the disk confirms it; otherwise the call says so and is not run again by itself.
A push that gave no whole answer is told as not known, never as nothing pushed.
