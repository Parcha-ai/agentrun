---
packages: @parcha/agentrun
kind: fix
---
Stopping a program on a run's computer no longer waits for the run's folder to be saved. The save still goes on, and one that fails is logged.
