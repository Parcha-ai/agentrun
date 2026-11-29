---
packages: @parcha/agentrun-serve
kind: fix
---
An agent saved asking to learn (`learning: true` or the loop's object) on a server whose learning is off (`--learning off`, `AGENTRUN_SERVE_LEARNING=off`) now says so: the create's `201`, an edit's `200` and a template apply's answer carry a warning at `definition.learning` (reason `not_allowed`) saying the server's learning is off and the agent's runs learn nothing until it is on. Until now the save answered with `warnings: []` and read back `learning: true`, so nothing told the owner its runs would never learn. The save itself is unchanged: nothing is refused, and the learning setting is kept as given for when the server's learning is on.
