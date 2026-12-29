---
packages: @parcha/agentrun-serve
kind: fix
---
One stall of the event loop no longer sheds reads, however long it lasted. A read was refused as 503 `loop_behind` while the loop's lag and the time it was held over the last 5 s were both past their bounds. A single hold of 2.5 s or more passed both by itself, so for about 2.5 s after it ended (longer with the cool-off when another came soon), every read was refused in a millisecond, on a loop that was free again. Those included the reads that had waited on the stall. The held time now leaves out the window's longest hold (`LoopWatch.longestMs`), so a loop is behind only when other holds held it too. Holds one after another still shed reads as before. On a server whose loop stalls for a few seconds every minute or so, reads went from refused about a tenth of the time to served. `AGENTRUN_SHED_LAG_MS` and `AGENTRUN_SHED_HELD_PCT` keep their meaning.
