---
packages: @parcha/agentrun-serve
kind: fix
---
A script's host outlives a stop signal sent to every process, as the run's process does: the jailed host of a JavaScript or Python script or of a workflow's code, and the lock a runner holds on a run's user. Each still ends with its script, the script's stop or deadline, or the run's process. A host ended by such a signal before it was handed a script is started once more, once. A script whose host ends before the script does (its memory, its CPU time) now names each call it made as completed, failed, or started without a reported result, instead of saying only that the script failed.
