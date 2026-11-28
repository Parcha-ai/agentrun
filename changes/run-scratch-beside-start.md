---
packages: @parcha/agentrun-serve
kind: feature
---
A run's scratch folder (`.agentrun/tmp`, bash's TMPDIR) is now made while the run starts, instead of before its tools are bound. On an Archil folder that mkdir waits for a sync, about 0.6 s that a Codex attach never needed. A program run with that TMPDIR (a shell exec, a background start) waits for the mkdir. If the mkdir failed, that first program fails with its error; before, the run failed at its start. The run's end sweeps the scratch only after the mkdir has settled.
