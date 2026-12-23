---
packages: @parcha/agentrun-serve
kind: feature
---
The runner starts each run's process with its harness's name in `AGENTRUN_RUN_HARNESS`, so a run-as helper can hold each harness to rules of its own. The name comes from the run's launch, or its agent where the launch names none. A value the runner's environment, the agent or the request sets under that name is never used.
