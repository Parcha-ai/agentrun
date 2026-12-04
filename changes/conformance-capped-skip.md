---
packages: @parcha/agentrun-computer
kind: breaking
---
A conformance case that needs more computers alive at once than the run's `--concurrency` now skips in words, its result's `capped` set to the cap, where it failed before; Core then reads partial (exit 3), never pass.
