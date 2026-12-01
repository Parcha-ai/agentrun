---
packages: @parcha/agentrun-serve
kind: fix
---
A runner now refuses a workflow's `code` node at its step unless its own environment allows code nodes (`--allow-code-nodes`, or `AGENTRUN_SERVE_CODE_NODES=1`). Before, only the run-start check refused such a run, and the interpreter's validation compiled and called each code node's transform as a probe before any step ran. With code nodes off, the step fails, the run fails, and the code is never compiled or called. A server started with `--allow-code-nodes` hands the setting to the runner beside it; a runner in its own process reads `AGENTRUN_SERVE_CODE_NODES` from its environment.
