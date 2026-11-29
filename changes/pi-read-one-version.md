---
packages: @parcha/agentrun-serve
kind: fix
---
pi's read on a computer asks it for a file's bytes once. pi reads a file in several ranges (its image check, its line scan, its head) and checks its size before and after, and each of those was a round trip to the computer: four stats and four reads, 700 ms to over a second on a remote box. A reader now reads a file of up to 8 MiB whole at its first call and answers every range and size from that one version, so pi's before-and-after check always sees a single version. A larger file is still read by range.
