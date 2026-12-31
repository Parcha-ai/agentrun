---
packages: @parcha/agentrun-serve
kind: feature
---
With `AGENTRUN_KEEP_UNSAVED_FILES=1` (off by default), a runner can finish saving a sandbox folder after the turn settles. The run shows `saving` during this time. Time spent solely on saving is excluded from run usage and charges.
- A new message or due wake can take the sandbox back. While a due wake waits, the folder is saved once and the sandbox stays available until its deadline.
- After workspace edits, a copied folder is saved before the next turn starts. An edited mount waits for pickup or expiry without showing `saving`. Both report `changed_on_disk` once.
- A shared copy saves only this run's changes and respects confirmed workspace removals. When both versions changed, the run's version is kept beside the disk's on a background save or pickup.
- Purging or deleting a run or deleting its agent releases the sandbox on the next save pass. Deleting a run clears its own files and copy records while preserving writes to its agent's shared files.
- Sandboxes stay for up to ten minutes, or two with a GPU or no computer interval. The host can request immediate release with `POST /v2/runs/{run_id}/cancel?at_once=true`. Runs with `live_usage_v1` keep none for saving.
