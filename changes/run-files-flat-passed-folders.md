---
packages: @parcha/agentrun-serve
kind: fix
---
A list of a run's files on a disk that ignores start-after no longer reads every page of a big folder it leaves out (a `.pnpm`, a `.git`). Where reading on would cost more, it lists the folders one at a time and never enters that one. The list itself is unchanged.
The server logs one `run_files_list` line for each list, with the run, the pages asked for and the time.
