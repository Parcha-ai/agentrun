---
packages: @parcha/agentrun-serve
kind: feature
---
The signed webhook sends `computer.process_exited` when a background command ends and `computer.released` when a held computer is let go. Match both messages by the computer's `id`.
