---
packages: @parcha/agentrun-serve
kind: feature
---
A run's commands are told the size of the run's computer. Each command and background command in a sized computer gets `AGENTRUN_CPUS`, `AGENTRUN_MEMORY_MB` and `AGENTRUN_DISK_GB`, each where the computer's size is recorded, and `OMP_NUM_THREADS` (the whole CPUs, at least 1) unless the computer's image, the run or the command sets it, so GNU `nproc` answers by it. A program started by argv, with no shell, gets it over the image's value. A held computer's commands get `OMP_NUM_THREADS` too, unless its image spec or their own env sets it. A command that itself starts the run's sandbox has none of them. Node's `os.availableParallelism()` and `node --test` don't read them: pass `--test-concurrency`.
