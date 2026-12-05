---
packages: @parcha/agentrun-serve
kind: fix
---
A running run's spend so far is summed once per journal revision instead of on every read. The sum renders the run's whole journal, and a running run's view (read again on every Timeline tick while a person watches) and the runs list each summed it every time, though it changes only when the journal does. The figure is now kept per run with the journal revision it was summed at (its entry count, last id and a hash of every id), and a read of the same journal takes it; any new entry sums again. It keeps a number per run, never the run's text, for at most 4,096 runs per store.
