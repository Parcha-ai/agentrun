---
packages: @parcha/agentrun-serve
kind: fix
---
A run whose tool calls write big values no longer grows the store by many times what it wrote. The live view's commit log (`pi_commit_writes`) stored pi's `pi.live` document whole at every commit. While a codemode script ran, that document held the arguments of every nested call so far, so a script writing n files logged each of them about n times. It also stored each tool task whole at every state change. Now the log leaves `pi.live` out, since the live view reads what runs now from the run's live row, and keeps a task with its strings cut at 4096 characters (a failed task's outcome stays whole). The live view reads nothing it lost. One codemode call writing 6 files of 8 MiB grew a SQLite store by 1170 MiB before and 175 MiB after, and its commit log went from 744 MiB to 0.13 MiB.

- A SQLite store's WAL file is cut back to 16 MiB once a checkpoint has copied it into the database (`PRAGMA journal_size_limit`). Before, it kept its largest size until the store closed.
- Unchanged: a call's input is still kept whole in pi's task row and in its `agentrun.call.start` entry, and `GET /runs/{id}` still reads both, so a read of such a run still takes time in proportion to what it wrote.
