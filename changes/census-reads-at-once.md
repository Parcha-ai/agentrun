---
packages: @parcha/agentrun-serve
kind: fix
---
A run's end-of-run file census now reads up to 8 of the run's files at once instead of one at a time. On an Archil disk each read is one HTTP request, so a run with a few hundred files used up the end's 60 s wait whatever their size. When that happened, the end wrote "unscanned" and the run's files were withheld from a cut read. The census itself is unchanged: the same files, the same entries in the same order, and the same caps. The one background retry after an end that made no census now has its own bound, `censusRetryMs`, which defaults to 5 minutes, or to `censusMs` when that is longer. Before, it got the same 60 s as the end, although no end waits for it.
