---
packages: @parcha/agentrun-serve
kind: fix
---
The copy for a second computer (`offload`) takes less time. The repository's files are compressed on the run's own computer, read once where there is room, and checked for secrets before anything is sent. Git's history goes along as before, and isn't checked. The copy is sent several pieces at a time. A server keeps at most 256 MiB of such copies in memory at once. The log says how long each part took.
