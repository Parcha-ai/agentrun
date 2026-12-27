---
packages: @parcha/agentrun-serve
kind: fix
---
A run in its own process that reads several files of 32 to 64 MiB at once reads them one after another. None is refused: a read waits for the one before it, and is let go when the run is stopped.
