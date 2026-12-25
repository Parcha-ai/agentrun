---
packages: @parcha/agentrun-serve
kind: feature
---
Shared runners require a Linux jail for scripts and workflow code, and loopback confinement for interactive panes. Update `agentrun-jail` with the runner. Set `AGENTRUN_PROCESS_CONFINEMENT=strict` to refuse ordinary CLI harnesses and recipes whose descendants cannot be confined.
