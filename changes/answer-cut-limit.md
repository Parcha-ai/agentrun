---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-acp, @parcha/agentrun-harness-codex, @parcha/agentrun-serve
kind: fix
---
A cut answer keeps the limit that sized its request. A raise during the answer leaves a run-cap cut as a run failure and a turn-limit cut as a wait for the next message or raise.
