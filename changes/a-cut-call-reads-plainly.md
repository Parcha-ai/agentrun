---
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-acp
kind: fix
---
A call cut because its agent stopped or left it before the answer (an agent over ACP, OpenCode) reads in plain words, on the run's page and for the model, after anything the call had already answered. Where the run's runner is closing it reads "interrupted: the process running it stopped before it reported an outcome; it may or may not have taken effect"; else "The agent stopped before this call was answered. It may have taken effect: check before you run it again."; after a person's stop or cancel, "Stopped before it finished."
