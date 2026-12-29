---
packages: @parcha/agentrun-serve
kind: fix
---
On a server started without `AGENTRUN_RUN_WAKES`, a wake a run set that a launch hook's host brings (`trigger_firing`) is refused 409 `not_continuable`, `details.reason` `wakes_off`, and nothing is written. The wake stays as it was: the same firing goes in once the server runs with the setting on, while its time lasts. A person's messages and triggers go in as before.
