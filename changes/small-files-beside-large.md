---
packages: @parcha/agentrun-serve
kind: fix
---
On an Archil server, a run started with small files doesn't wait for the large files of other runs being started. All starts share the copy slots: at most 3 files are copied at a time, at most 2 of them over 1 MiB. A start that is cancelled or runs out of time while a small file's write is unanswered gives its slot back.
