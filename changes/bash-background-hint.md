---
packages: @parcha/agentrun-kernel, @parcha/agentrun-serve
kind: fix
---
On a computer, `bash` still warns that programs left running end with the command. Its description and timeout guidance now suggest `bash_background` only when the agent has that tool.
