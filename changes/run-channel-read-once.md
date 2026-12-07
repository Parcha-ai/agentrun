---
packages: @parcha/agentrun-serve
kind: fix
---
The channel between the runner and a run's process now gathers a frame once it has fully arrived, in one copy. Before, it copied everything received so far on every chunk. A frame of 8 MiB that arrives in 64 KiB chunks now costs one 8 MiB copy, where it cost about 550 MB of copies (about 170 ms down to about 6 ms on a laptop core).
