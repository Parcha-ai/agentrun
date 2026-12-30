---
packages: @parcha/agentrun-serve
kind: fix
---
With `AGENTRUN_KEEP_UNSAVED_FILES=1` (off by default), the files of a run whose last save did not land are saved without waiting for its next message: one minute after its end, and again after five. Once they are saved, the run no longer says that files may be missing (`folder_sync_failed`), and its sandbox goes.
- The run's next message comes first, and has the sandbox at once. Of several servers one makes the save.
- A file of the run written or deleted through the workspace disk's file API since its end stays as it is. While a save is under way such a change answers 409 `home_busy`, which may be sent again.
- The runner's log says what came of each save (`unsaved_files_save`: `saved`, `not_saved` with why, or `taken_back`).
