---
packages: @parcha/agentrun
kind: breaking
---
`agentrun pi` has been removed. Stop any live Pi pane with `agentrun runs stop RUN_ID` and use a regular run for the Pi harness. An `agentrun-pi` program left on PATH by an older CLI is no longer run by `agentrun pi`.
