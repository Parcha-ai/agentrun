---
packages: @parcha/agentrun-serve
kind: fix
---
A run in a process of its own reaches its first model request sooner. Its process used to read its launch, its row and its revision from the store again over its runner's channel, five round trips one after another, though its runner had just read all three at the claim. The runner now hands those reads to the process with its start (the launch's body, never its sealed bytes), and the process's dispatch, its loop's choice and its spec take them from there. The spec asks for the server's Archil settings beside those reads, and the run's gate reads its tool settings and its approvers at once.
