---
packages: @parcha/agentrun-serve
kind: fix
---
A Codex pane's model can use `agentrun-secret` where the sandbox's shell is sh, as a hosted box's is. Codex runs the model's commands there as `/bin/sh -c`, and the relay refused every use, `ls` included, since it read only `bash -c`. sh (dash) takes no function named `agentrun-secret`, so the relay now runs a command that uses it under bash, with its flags kept. Every other command runs as Codex sent it. Nothing ran before (each use was refused), so nothing reached a command that shouldn't have.
