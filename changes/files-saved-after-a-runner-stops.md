---
packages: @parcha/agentrun-serve
kind: fix
---
A run whose files are still being saved when its runner stops keeps its computer for the next runner, as other computers are kept at a stop. The next runner copies the run's folder again, whole, before the run goes on. The run says that files may be missing until then; once they are saved, a new timeline row says so (`phase: "folder_sync_landed"`) and `folder_sync_failed` leaves the run's view. A computer that is not taken back in time is deleted, and the run goes on saying that files may be missing.
