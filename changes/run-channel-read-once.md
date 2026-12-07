---
packages: @parcha/agentrun-serve
kind: fix
---
The channel between the runner and a run's process now reads a frame into one buffer the size its head gives (bounded by the channel's frame cap), copying each chunk's bytes in as they arrive; a frame that arrives in one chunk is read in place. Before, it copied everything received so far on every chunk. However many chunks a frame comes in, the channel holds one buffer for it, never one per chunk. A frame of 8 MiB that arrives in 64 KiB chunks now costs one 8 MiB copy, where it cost about 550 MB of copies (about 170 ms down to about 6 ms on a laptop core).
