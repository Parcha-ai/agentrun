---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: fix
---
A computer's connection ends when it sends lines nobody asked for: more than 1,000 of them, or 4 MiB in all. Late answers to calls that were given up do not count. The connection is made again once; a computer that does it a second time is given up, its calls fail in words, and no new one is started in its place in that run. A computer you attached yourself is closed with `1008`, and after the second time with `4400`: update its driver and pair it again.
