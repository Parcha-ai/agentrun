---
packages: @parcha/agentrun-harness-codex, @parcha/agentrun-serve
kind: fix
---
On a busy machine, a turn on Codex could fail when a script's own process had ended and the check for it was slow: the check could answer late, with what it saw before the end. It now looks once more after its wait, and takes 15 seconds at most.
