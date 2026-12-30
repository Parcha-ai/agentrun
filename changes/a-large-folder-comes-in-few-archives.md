---
packages: @parcha/agentrun-computer
kind: fix
---
A run's folder on a Daytona or boxd computer is copied in few archives. A directory comes as one archive where at least half of its files, and of their bytes, are new, however many directories are under it. An archive that keeps breaking off is copied by the directories under it.
