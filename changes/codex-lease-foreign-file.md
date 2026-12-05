---
packages: @parcha/agentrun-harness-codex
kind: fix
---
A Codex session directory whose newest `.lease-<n>` file the harness cannot have made now refuses the acquire with an error naming the file, instead of holding the process. Before, a FIFO under that name (or a link to one) blocked the host's event loop on a synchronous read, and a number past the largest safe integer made the acquire retry the same file in a loop that never yielded. The lease file is now opened without following a link and without blocking, and read only when it is a regular file. Lease files the harness makes are unchanged.
