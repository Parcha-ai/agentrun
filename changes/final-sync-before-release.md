---
packages: @parcha/agentrun-serve
kind: fix
---
A synced folder's final sync now runs before the run's end or park is written, under the run's live claim, instead of in the release after the end. A sync that fails, or does not finish within 15 s (`FINAL_SYNC_MS`), is recorded on the run's timeline as an `agentrun.folder_sync_failed` row saying files written since the last sync may be missing, and on the runner's log as one `final_sync_failed` line at level `error`. The run still ends or parks with its own outcome, and a sync that runs past its deadline no longer holds the run's release. The release after the end makes no second sync, so a computer whose release is under way only waits on its delete. Computers without a synced folder are unchanged, and so is a run that captures a moved project: its capture syncs the folder before the end, as before.
