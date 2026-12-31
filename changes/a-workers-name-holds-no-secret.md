---
packages: @parcha/agentrun-serve
kind: fix
---
A lead can't give a worker a name that holds a value kept secret, such as a key its run was handed: the start is refused, nothing is written, and the lead picks another name. A worker's name is shown on both runs and to the whole team.
