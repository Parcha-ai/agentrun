---
packages: @parcha/agentrun-serve
kind: fix
---
The computer janitor no longer recovers a terminal run's computer while that run's release may still be under way. A run's end is written before its release makes a synced folder's final sync and deletes the computer, so the vendor sweep now leaves the computer of a run that ended within the release's bound (`releaseBoundMs`, 35 s by default) and recovers it on a later sweep. A terminal run with no end time has no release to wait for, so its computer is recovered on either listing: the bulk sweep did so before, and the scoped sweep, which skipped such a run before, now does too. A failed final sync is now also said on one `final_sync_failed` log line at level `error`, naming the run, the computer's provider and the failure's code, so it can alert; before, it reached only the runner's generic release warning.
