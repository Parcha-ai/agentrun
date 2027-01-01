---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: fix
---
With `AGENTRUN_KEEP_UNSAVED_FILES=1` (off by default), a run whose folder's last save did not land keeps its sandbox for ten minutes past its end. The run's next message goes on in it at once, and its files are saved while it works.
- Until they are saved the run goes on saying that files may be missing (`folder_sync_failed`); the turn's end waits for them as for any save.
- It holds for a turn that completed and for one a person stopped. Every program in the sandbox is ended first; where the sandbox does not confirm that, or does not answer, it goes as before.
- An agent's runs keep three such sandboxes at once at most. The kept time is in no run's cost: a usage line's `quantity` holds it and its `unheld_quantity` says how much of it was kept, so who bills by quantity takes that off. A run deleted meanwhile has its sandbox ended at once.
- The runner's log says why one was kept or not (`unsaved_files_keep`) and how a keep ended (`unsaved_files_keep_over`: `taken_back` or `gone`, with its seconds).
