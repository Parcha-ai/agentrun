---
packages: @parcha/agentrun-serve
kind: fix
---
Analytics no longer counts a tool call as an error when it was refused before it ran, or when its result is marked as closed by the run's end. It still counts as a call. A call with no result yet when the run's figures are taken, such as a CLI harness's call that a stop cuts, still counts as an error. Runs that already ended keep the count stored at their end, so a chart over old and new runs shows a step.
