---
packages: @parcha/agentrun-serve
kind: fix
---
A cancel of a run whose turn is already over ends the sandbox that was kept for files its last save left (`AGENTRUN_KEEP_UNSAVED_FILES`). The run stays as it ended, and the cancel answers as before. A sandbox whose provider has no price on this server, though its time costs something, is not kept for files.
