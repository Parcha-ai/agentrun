---
packages: @parcha/agentrun-serve
kind: fix
---
A stop of a run parked at its spend cap no longer deletes the computer the park kept. A follow-up that raises the cap within the keep's time goes on on the same one, with its programs and files.
- The keep's time is unchanged. With no follow-up the computer is deleted then, and its mount credential removed.
- A cancel or a purge still deletes it, within seconds. If the runner that handled the stop is gone, the next sweep does. A purge of a run whose computer is pinned to its live runner (Docker) deletes it at the end of the keep's time.
- A stop of a run parked for anything else works as before. A runner of an earlier version deletes the computer as before. A run with live usage works as before too: its delete and its follow-up wait on its final usage.
