---
packages: @parcha/agentrun-serve
kind: fix
---
In Mode 2, a run's own process can no longer get its disk's Archil mount credential. Archil's mount tokens reach the whole disk: a token user names no folder, and a mount names its folder on the client's side. The folder Workspace a runner hands a run's process used to answer `mountSpec()` with a freshly minted token, so code in one run could mount, read and write every other run's folder on the same disk.
- That Workspace now refuses `mountSpec()` (`WorkspaceError` `REFUSED`), on itself and on any Workspace its `attach` answers, and mints nothing at Archil. Its file calls, execs and attach need no token and work as before.
- The runner still mints the run's credential for the computer that mounts the run's folder, and that computer's root helper is still the only process that takes it: the run's tools in the computer never see it. Resumes, kept computers and synced folders are unchanged.
- A run that needs its folder kept apart from other runs' at Archil itself, not only by serve, still needs its own disk (`archil_disk` on the run's start), since Archil has no path-scoped token.
