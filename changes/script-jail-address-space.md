---
packages: @parcha/agentrun-serve
kind: fix
---
`agentrun-jail exec` now sets a default address-space limit (RLIMIT_AS) of 10 GiB, up from 8 GiB. The limit is a backstop, not a memory cap: a script's memory is bounded by codemode's 256 MiB WebAssembly limit. Most of the host's address space is reserved at the engine's start and never touched. On Node 26, the image's Node, the Python script host peaks at 7.41 GiB, because Node 26 reserves 256 MiB more per isolate and does not shrink to fit. Under 8 GiB that left 0.59 GiB, less than one more Worker (0.88 GiB). The next Node or Monty release that added a Worker or a code range would have ended every jailed Python script at its start. Under 10 GiB the Python host has 2.59 GiB of room, and JavaScript has 4.54 GiB.
