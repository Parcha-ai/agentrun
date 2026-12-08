---
packages: @parcha/agentrun-serve
kind: fix
---
On a server with no Docker daemon whose run folders are on its own disk, `computers_providers` (and `GET /v2/computers/providers`) no longer says a vendor sandbox needs Archil turned on when it skips Docker for a held computer. A computer held with no agent mounts no run folder, so the skip names every vendor sandbox that binds no folder of this machine, as it does for a desktop. An agent's run keeps the Mode 1 words: its sandbox holds the run's folder.
