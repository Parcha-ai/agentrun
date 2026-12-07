---
packages: @parcha/agentrun-serve
kind: fix
---
A run's process keeps the server's Archil settings (`AGENTRUN_ARCHIL_REGION`, `AGENTRUN_ARCHIL_S3_URL`, `AGENTRUN_ARCHIL_IMAGE`). Started with the run environment's list, it had lost them, so on a server set to Mode 2 by its environment it opened its local folder while its runner held the folder on Archil, and its first call on a remote sandbox was refused ("it mounts a synced folder under epoch 1, not a bind of …").
