---
packages: @parcha/agentrun-serve
kind: fix
---
A computer whose release makes the last copy of its synced folder itself (a pane's sandbox let go when idle, lost or at the pane's end) is no longer kept on by a copy that never answers. Before, only a cut connection ended that wait: with the connection alive, the release waited without a limit, and the computer ran on. Now that copy has the limits the run's final sync has: given up after 15 s without getting further, and at 45 s whatever it does. The computer is then let go and its time ends there. The files saved before stay whole, the runner logs `final_sync_failed`, and the pane's run says that files written since the last sync may be missing (the run's `folder_sync_failed`), also when a person's stop ended the run before that copy was given up. A copy that is slow and still moving inside those limits is waited for as before, and a person's stop gives it that time.
