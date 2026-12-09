---
packages: @parcha/agentrun-serve
kind: fix
---
On a server that keeps its files on Archil, `POST /v2/files` makes fewer disk calls in a row. Archil makes no parent folder for a write, so the first write under each new file's folder was refused, the folders above it were listed, the folder was made, and the file's bytes were sent a second time: seven calls one after another for one file. The file's folder is now made first, beside its name in the index, then its bytes are written, then its record: three steps, and the bytes are sent once. The folder for the marks of the runs given the file is made then too, so the first run started with a file writes its mark in one call instead of five. Files uploaded before this change work as before.
