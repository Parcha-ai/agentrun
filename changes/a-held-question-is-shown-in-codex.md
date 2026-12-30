---
packages: @parcha/agentrun-harness-codex, @parcha/agentrun-serve, @parcha/agentrun
kind: fix
---
A Codex terminal joined to a run now shows the question the run asks while its session is held open (a browser is open, say): it showed only the `ask_person` call until the thread was read again. A turn that ended at a question reads as completed also when another call of the model's came after the question, and such a turn that a person stopped is no longer read back as completed.
