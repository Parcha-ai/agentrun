---
packages: @parcha/agentrun-serve, repo
kind: fix
---
`agentrun learning connect` prints the reason the server gave for a refusal, not its HTTP status alone. `agentrun-connector remote` names the missing program where `agentrun-serve` or, with `--bridge`, `node` is not on the `PATH`. The console no longer says that a connected native agent learns by compiling workflows: it learns from corrections.
