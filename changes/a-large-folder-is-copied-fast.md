---
packages: @parcha/agentrun-computer
kind: fix
---
A folder or a file of any size on a Daytona or boxd computer is copied into the run's folder by the fast road. Its archive comes in pieces of 64 MB, at most two of an archive in the computer at once. A file deleted while the archive is made is left out of it, and an archive that ends part way is made anew for the files that are still missing. A copy that takes the slow road says why in the log.
