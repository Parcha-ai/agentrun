---
packages: @parcha/agentrun-serve
kind: feature
---
Timeline now records a single `phase` line at a run's end when running background commands were ended with the run (`Ended with the run: N background command(s) that was/were still running.`), and writes nothing when none were running.
