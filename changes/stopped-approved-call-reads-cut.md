---
packages: @parcha/agentrun-serve
kind: fix
---
On a run's Timeline, a tool call that was allowed and running when a person stopped or cancelled the run reads as interrupted. One the stop came before reads as not run.
