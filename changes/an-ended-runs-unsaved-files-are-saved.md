---
packages: @parcha/agentrun-serve
kind: feature
---
With `AGENTRUN_KEEP_UNSAVED_FILES=1` (off by default), the sandbox of a run whose last save did not land stays until its files are saved, ten minutes at most, however the turn ended: completed, failed, stopped or cancelled. A runner saves them without waiting for a message, and the sandbox goes then. The run is over at once, and the kept time is counted to no run.
- Until they are saved, `GET /v2/runs/{run_id}` says `saving`. Once they are, the run no longer says that files may be missing (`folder_sync_failed`).
- The run's next message comes first, and has the sandbox at once. A runner that stops gives its save to another.
- `POST /v2/runs/{run_id}/cancel?at_once=true`, from the server's own token alone, has the sandbox go with the turn, also for a run that already ended. `features.cancel_at_once` says that the server takes it.
- A run that pauses with its last save failed has its files saved while it waits.
- A file of the run written or deleted through the workspace disk's file API since its end stays as it is. While a save is under way such a change answers 409 `home_busy`, which may be sent again.
- An agent's runs keep three such sandboxes at once at most, a workspace's ten; one with a GPU stays two minutes.
- The runner's log says what came of each save (`unsaved_files_save`: `saved`, `not_saved` with why, or `taken_back`).
