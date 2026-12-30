---
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-codex
kind: fix
---
A question the agent asks you no longer reads as a crash in a joined Codex terminal: its turn is told as completed, not "Conversation interrupted", and a terminal that joins later reads the question and its choices as a message of the agent, not "Called ask_person".
