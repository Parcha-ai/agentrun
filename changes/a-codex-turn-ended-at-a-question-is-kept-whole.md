---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-codex, @parcha/agentrun-serve
kind: fix
---
The last lines of a turn that a stop or a question to the person ends are kept also when a save is under way at that moment: a Codex agent knows what it asked and what its calls gave, and a terminal that joins reads the question.
