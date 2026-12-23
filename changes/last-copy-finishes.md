---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: fix
---
A run that ends or is stopped lets the last copy of its computer's files finish while the copy still moves. Before, that copy had 15 seconds whatever it did, so a large folder could be cut short.
- A copy that stands still for 15 seconds is given up, as before, and the run says so (`folder_sync_failed`).
- The last copy waits 45 seconds at the most. The computer's time while they wait is the run's, as before.
- A server that shuts down still ends the copy inside its own shutdown window, and the run then says that files may be missing.
