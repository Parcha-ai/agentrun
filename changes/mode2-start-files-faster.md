---
packages: @parcha/agentrun-serve
kind: fix
---
A Mode 2 run started with `file_ids` is answered sooner. The run's disk is checked while its files' records are read, and its folders are made once, from the top down, while its files are marked as the run's. Before, each file's write was refused for the missing folders, then looked for and made them itself, holding one of the server's two copy slots meanwhile. The server's log now says the parts of such a start as the steps `run.files.disk`, `run.files.ready` and `run.files.copy` (with `count` and `waited`, the longest wait for a copy slot in ms).
