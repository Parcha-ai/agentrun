---
packages: @parcha/agentrun-harness-acp
kind: fix
---
A coding agent's long session is kept longer: the next message goes on in the same session where it used to start a fresh one. A session with a file too large to copy (over 16 MiB) now starts fresh with a note of the conversation, where the next message used to go on from an older copy of it without a word.
