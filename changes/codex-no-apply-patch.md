---
packages: @parcha/agentrun-harness-codex
kind: fix
---
With the built-ins off, a Codex thread's developer instructions now end with a line saying there is no `apply_patch`, neither a tool nor a shell command, and to edit files with the tools it was given. Codex's own instructions still told the model to edit with `apply_patch`. For a model its catalog lacks, its fallback instructions show it as a shell command. A model that followed them ran `apply_patch` in the host's shell, got "command not found", and wrote the file on its next turn: one failed call and one turn per edit. With the built-ins on, `apply_patch` runs through Codex's shell, and the instructions are the agent's alone.
