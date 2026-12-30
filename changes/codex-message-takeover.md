---
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-codex
kind: fix
---
Messages from people, leads and wakes each appear once in a Codex conversation, even when another runner takes over the run. Two messages with the same words still appear separately. If the saved session cannot confirm delivery, the model may read a message twice, and the run’s timeline says so.
