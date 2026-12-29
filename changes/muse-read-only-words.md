---
packages: @parcha/agentrun-harness-acp
kind: fix
---
Muse Code's model is no longer told that its session is read-only. Muse says so whenever its own file and shell tools are off, and a model that believed it answered that it could not write files, without calling the tools it had. It is now told that Muse's own tools are off and to use the tools it is offered for any file or command work.
