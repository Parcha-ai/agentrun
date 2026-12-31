---
packages: @parcha/agentrun-serve
kind: fix
---

The server reaches a run's folder on its own disk from the data folder name by name and follows no link on the way, for each read, write, copy, mount and delete. A run's screen recordings on that disk now lie in `<data>/recordings/<agent>/<run>`, in no agent's folder; those of earlier versions are moved there once, at the server's start. Where runs have users of their own, the recordings stay the server's user's. A data folder whose store is set up is no longer searched for an earlier version's files in the agents' folders.
