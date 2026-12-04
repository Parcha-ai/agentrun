---
packages: @parcha/agentrun-serve
kind: fix
---
`agentrun-jail` counts the uid's tasks for its RLIMIT_NPROC cap in a child of its own, so its own limit never drops while it counts. The count lowers the soft limit step by step until a fork is refused, and that limit holds every thread of the process it is set on. Run in the jail itself, a thread the Go runtime started meanwhile (a GC worker, or the hand-off after a preemption) could fail past the runtime's retries and end the jail with a Go traceback before the program ran, which a caller read as a runner that can't jail scripts. The child is a raw fork holding only the forking thread: it runs nosplit code and raw system calls only, with every signal blocked, and writes what it found to a pipe. The jail keeps every judgment: an answer outside the range, a uid at its hard limit, or a child that ends without saying all of it is no count, and the jail refuses with nothing run.
