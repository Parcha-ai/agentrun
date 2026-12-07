---
packages: @parcha/agentrun-serve
kind: fix
---
Timeline event streams wait for new activity without replaying the run's journal. An open stream on a stopped run can still follow it when a new message reopens it.
