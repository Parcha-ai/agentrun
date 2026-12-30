---
packages: @parcha/agentrun-serve
kind: fix
---
On a run's Timeline, a tool call that ran once it was allowed and was then cut off (the run stopped or ended, or the process running it ended) says on its outcome row that it was interrupted. Only the call's own `tool_result` row carries `interrupted: true`.
