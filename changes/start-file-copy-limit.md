---
packages: @parcha/agentrun-serve
kind: fix
---
On an Archil server, a run started with large files has 65 s to copy them into its folder, up from 45 s.

- A start refused at that limit says how many files it had, their size and what to do. Its steps and their times are in the server log.
- Cancelling a run's id while its files are still being copied stops the copy, and no run is made.
- Revoking the API key that sent the start also stops it, and so does hanging up on a start sent without an `Idempotency-Key`. With a key, sending the start again answers its run.
- After a refused start, its run id can be used again once everything the copy wrote has been removed, so the next start's folder holds only its own files.
