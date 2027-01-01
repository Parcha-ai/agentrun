---
packages: @parcha/agentrun-computer
kind: fix
---
The helper sets and verifies `nosuid` and `nodev` on an experimental shared Archil disk before commands may run. If either can't be set, the disk is taken off again.
