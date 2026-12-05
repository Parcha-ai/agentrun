---
packages: @parcha/agentrun-harness-codex
kind: feature
---
A new Codex session starts its machine and Codex's app-server when it opens, and initializes it, while the host still writes the run's first message: the first turn starts on a process that is up, where it used to spawn and initialize one after the send. Nothing of the run's input reaches the process before the send: the thread, its instructions and the turn start after it. A session that ends before its first message (closed, or its host's signal) kills the early process and closes its model proxy. A session that already has a thread (a later message, a resumed run) starts Codex at its send, as before, and so does a session with Codex's built-ins on. The session's model proxy now starts while Codex's bundled model catalog is read, not after it.
