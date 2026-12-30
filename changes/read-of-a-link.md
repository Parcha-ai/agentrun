---
packages: @parcha/agentrun
kind: fix
---
Reading a symbolic link among a run's files on an Archil disk answers 404 `not_found`, as on a server's own folder, instead of a 500.
