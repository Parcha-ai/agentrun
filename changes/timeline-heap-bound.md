---
packages: @parcha/agentrun-serve
kind: fix
---
A run's timeline can no longer take the server's heap. A production server ran out of memory (its heap went from 500 MiB to its 1.9 GiB limit in 49 s) while a long run's timeline was being read for 13.8 s.
- Readers of one run share one build of its rows. Before, each reader built every row of the run for itself, so a console following the run and a caller retrying a slow read held as many copies at once. Now at most one build runs per run, and the readers who arrive during it share the next one. A page's status is still never ahead of its rows.
- The row logs the timeline reader keeps between reads are held to 64 MiB of rows. Before, every run read since the start kept its log for the process's life. The run read least lately goes first, and the one just read always stays. A reader of a log that went gets every row again, with `reset`. A log keeps a digest of each row, not a second copy of its words.
- A cursor from before a run's log was made answers with `reset`, even one from this process.
- A new `server_heap_high` warning names the work under way (each request's method and path, and each background build) while the heap climbs. The heap is read every second. The line is said when the heap passes 60% of its limit or grows 256 MiB within 10 s, and again at each further 256 MiB. The minute gauge alone left no trace of the request behind an out-of-memory end.
