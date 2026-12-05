---
packages: @parcha/agentrun-serve
kind: fix
---
A run's learning reads only the runs started by the same caller as that run. Each run now records who it was started for (the server token or console key that started it, the person a backend names in the new `AgentRun-Caller` header, or its trigger), and the compile turn's traces, the runs `compile_after` counts, a promotion check's replay inputs and the disagreements a revise is told are all limited to that caller's runs. Before, every earlier run of the agent fed these prompts, so one person's inputs, tool results and answers could reach a prompt made for another person's run of the same agent.
What the agent learned (its corrections and promoted workflows) is still shared by everyone who runs it.
Runs started before this release record no caller: they are no run's history, and a run without a caller compiles nothing and starts no check. Each person's learning therefore starts counting toward `compile_after` from their first run on this release.
