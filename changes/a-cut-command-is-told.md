---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel, @parcha/agentrun-harness-acp, @parcha/agentrun-harness-claude, @parcha/agentrun-harness-codex
kind: feature
---
When a runner stops while a run's command is running, the model is told what became of the command once the run goes on: that it was ended, and after how many seconds, or that it ended by itself, with its exit code. One that ended without an exit code is told as one that something else may have cut short. A command whose end the stopping runner could not see is looked for by the next one in the same computer, and ended there before the model is asked anything.
