---
packages: @parcha/agentrun-harness-acp
kind: fix
---
A run stopped while its tool server starts no longer leaves the start's own check (`beforeStart`) to refuse with nobody listening, which ended the whole process as an unhandled rejection.
