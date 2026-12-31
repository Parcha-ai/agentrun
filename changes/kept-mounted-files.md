---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: fix
---
With `AGENTRUN_KEEP_UNSAVED_FILES=1`, a computer on a shared disk whose last save fails stays up for up to an hour, so that a later save can still take its files. A folder is mounted again once the computer kept for it has ended. The run says when it waits for that (`folder_wait`), and when files saved late may have replaced newer ones (`folder_warning`).
