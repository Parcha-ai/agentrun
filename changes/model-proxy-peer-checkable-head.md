---
packages: @parcha/agentrun-kernel
kind: fix
---
A session's model proxy no longer reads the whole TCP table of its network namespace at its start to learn that the caller check can run: it reads the table's head. On a host of many sockets (14,000 on the one measured) the whole table is megabytes the kernel writes on each read, and that read sat before the harness was started: a Codex session's start to its first model request was 755 ms at the median, and is 452 ms with this change, on one loaded CPU. A container in a network namespace of its own has a small table and gains little.
