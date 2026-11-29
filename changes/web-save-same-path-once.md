---
packages: @parcha/agentrun-serve
kind: fix
---
Two `web_save` calls to one path in the same turn no longer both answer `ok: true` while only the last write is kept. A run's saves of one path now go one at a time, so of two at once exactly one saves and the other gets the "already holds a file" refusal, and the answer always matches the file on disk. On a run disk whose file API has no create that never replaces (an Archil run disk), this was data loss: the first file was overwritten and reported as saved. Saves of different paths still run in parallel. A file another writer makes at the path (a command, outside the run's process) between web_save's check and its write on such a disk can still be replaced; the local folder and a computer's folder keep it.
