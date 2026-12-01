---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: breaking
---
A run's computer belongs to its server and to that one run: it carries the server's id (label `agentrun.server`, from `runLabels(run, epoch, server)`), and its create request (its name) holds the server's id and the run's start, so two servers on one vendor account never take, attach or delete each other's computer for a run of the same id, and a run made again under a deleted run's id never gets that run's computer back; `releaseOlder` takes `labels` to hold its release to them, and Orgo names hash the run with its server (`runHashOf`). A run computer made before this change is not adopted: a run in flight across the upgrade resumes on a new machine, and the old one is ended at its deadline by any server's janitor.
