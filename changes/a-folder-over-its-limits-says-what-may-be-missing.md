---
packages: @parcha/agentrun-serve
kind: fix
---
A run whose last save left out what is over its folder's limits, or an entry that can't be saved, and could not read another file either, says in `folder_sync_failed` that other files may be missing too. With `AGENTRUN_KEEP_UNSAVED_FILES=1` it keeps its sandbox for its next message.
