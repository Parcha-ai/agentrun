---
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-claude, @parcha/agentrun-harness-codex, @parcha/agentrun-kernel
kind: fix
---
A stop right after a message stops that message: in a joined terminal, Esc pressed before the message's turn has begun ends that turn before the model is asked. The next message is sent with the stopped one's words and a note that it was stopped.
