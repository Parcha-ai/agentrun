---
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-claude
kind: feature
---
In a Claude Code terminal joined to a run (`agentrun claude`), typing `@` and a few letters now lists matching files of the run's folder and completes the name with Tab. The names come from the run's computer: a run with no computer, or one not made yet, lists none.
