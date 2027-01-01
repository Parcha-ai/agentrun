---
packages: @parcha/agentrun-serve
kind: fix
---
A command sent to a second computer with `offload` reads that computer's size in `AGENTRUN_CPUS`, `AGENTRUN_MEMORY_MB` and `OMP_NUM_THREADS`, so GNU `nproc` answers by it. A value the command sets itself stays.
