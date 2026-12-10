---
packages: @parcha/agentrun-serve
kind: perf
---
A run's read tool takes half the round trips to its workspace. pi's read looked at a small file 8 times: 3 stats and 4 ranged reads before the text, then 1 stat after. On a remote disk each is a round trip, about 60 ms on staging. It now takes 4: the reader's first look reuses the stat it was opened with, and a file of at most 1 MiB is read whole once, with its ranges (the image-type check, the text, the line scan) cut from those bytes. The stat after the text is still taken fresh, and any later look drops the kept bytes, so a file that changes while it is read is read again as before.
