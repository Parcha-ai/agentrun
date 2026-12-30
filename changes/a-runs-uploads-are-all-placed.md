---
packages: @parcha/agentrun-serve
kind: fix
---
On a server that keeps its files on its own disk, a run gets every file it was started with, also when its runner ended while they were being copied in and when its project has an `inputs/` folder of its own.
