---
packages: @parcha/agentrun-serve
kind: feature
---
A run is opened again by a person's message, a trigger, another agent or a wake it set itself, and by nothing of the
server's own: a wake that an earlier version's server set opens nothing any more. `goal` on a run's start or message and
`by_host` on a stop, which an earlier version took from a server's host, are read over, and
`capabilities.features.run_goes_on` is gone. The docs of the `run.ended` webhook say that it means that the run's turn is
over: the run may go on afterwards, and its next end sends another.
