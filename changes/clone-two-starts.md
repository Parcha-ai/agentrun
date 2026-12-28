---
packages: @parcha/agentrun-serve
kind: fix
---
Two starts of one agent no longer write over each other's files when both clone its repository, and each is told what is there. A disk that makes no hard links gets no clone, and the agent is told so.
