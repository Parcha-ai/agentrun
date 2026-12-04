---
packages: @parcha/agentrun-serve
kind: fix
---
A run's own end no longer blocks the runner's event loop on `/proc`. While the run's process is alive, the runner reads its process tree asynchronously, from each process's `stat` alone, and kills what it finds. It does this again until a read finds nothing left, at most 4 times, and says so on its log if something is still there. A process the run starts in a session of its own while a read is under way is found by the next one. Before, it read every process's `stat` and `status` up to four times, synchronously, for 0.3 to 1 s each on a busy host. If the run's process dies during a read, what that read found is still killed. An end for memory, or a stop the run's process did not take in its grace, does the same rounds first, the run's process left alive to hold what a round missed, then kills it with the rest. Zombies are left out of the reads. A `stat` the runner could not read for want of a file descriptor is read once more, and if it still fails, the runner's log says so.

The subreaper shim's start probe now runs the runner's own node instead of `/bin/true`, without the runner's `NODE_*` variables. It tries once more after a timeout or a spawn error, so one transient answer no longer drops the shim for the runner's life. The runner's log line says the shim failed its probe and why.

`PERL_UNICODE` and `PERL_SIGNALS` join `PERL5OPT`, `PERL5LIB` and `PERLLIB`: the shim's perl never sees them, and they are given back, unchanged, to the run's program. Before, a value perl can't read ended it with status 25.
