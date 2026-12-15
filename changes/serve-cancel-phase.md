---
packages: @parcha/agentrun-serve
kind: fix
---
A cancelled run now adds a “Run cancelled” phase to its timeline so followers see the cancellation even when the agent was waiting for an answer. Runs that ended on older versions keep their original timelines.
