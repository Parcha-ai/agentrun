---
packages: @parcha/agentrun-serve
kind: fix
---
A run's own end no longer blocks the runner's event loop on `/proc`. It reads the run's process tree once while the run's process is alive and once after it exits, both asynchronously and from each process's `stat` alone. Before, it read every process's `stat` and `status` up to four times, synchronously, for 0.3 to 1 s each on a busy host. An end for memory reads the tree the same way.

The subreaper shim's start probe now runs the runner's own node instead of `/bin/true`. It tries once more after a timeout or a spawn error, so one transient answer no longer drops the shim for the runner's life. The runner's log line says the shim failed its probe and why.

`PERL_UNICODE` and `PERL_SIGNALS` join `PERL5OPT`, `PERL5LIB` and `PERLLIB`: the shim's perl never sees them, and they are given back, unchanged, to the run's program. Before, a value perl can't read ended it with status 25.
