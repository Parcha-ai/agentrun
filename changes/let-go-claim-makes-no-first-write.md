---
packages: @parcha/agentrun-serve
kind: fix
---
A claim its runner no longer holds makes no first write to its run's folder: neither the folder on an Archil disk, nor the opening message in it. A person's stop is no such case: the run's process still starts, takes the stop and ends the run.
