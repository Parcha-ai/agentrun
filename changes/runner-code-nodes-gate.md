---
packages: @parcha/agentrun-serve
kind: fix
---
A runner now refuses a workflow's `code` node at its step unless its own environment allows code nodes (`--allow-code-nodes`, or `AGENTRUN_SERVE_CODE_NODES=1`). Before, only the run-start check refused such a run, and the interpreter's validation compiled and called each code node's transform as a probe before any step ran. With code nodes off, the step fails, the run fails, and the code is never compiled or called, alone, in a nested workflow or in a map's items. The run's error is the new `code_nodes_off` (`RunErrorCode`), whose message names the step that did not run and how to turn code nodes on. A server started with `--allow-code-nodes` hands the setting to the runner beside it; a runner in its own process reads `AGENTRUN_SERVE_CODE_NODES` from its environment.

A learned workflow's run now also hands the interpreter a code runner that refuses every `code` node, behind the draft check that already refuses a learned workflow with one, so such a node never runs even if it got past that check.
