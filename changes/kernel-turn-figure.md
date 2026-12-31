---
packages: @parcha/agentrun-kernel
kind: feature
---
The cap rule can hold a run's turn to a figure of its own beside the run's cap: `runCap` and `beforeRequestOf` take an optional `turnFigure`. A step goes out only if it fits both, and a refusal says which of the two limits it met (`figures.limit`). With no figure given, nothing changes.
