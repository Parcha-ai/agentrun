---
packages: @parcha/agentrun-serve
kind: fix
---
With `AGENTRUN_RUN_WAKES=1`, a stop or cancel sent again with the same key ends a sleeping run's wakes, and one sent as a wake opens the run ends that turn. A turn a person's message opened goes on. A request that names an older `last_message_id` is answered `412`, with the run's wakes ended.
- While a run waits for a person, its waiting wakes are read every 30 seconds.
- A wake that was stopped, turned off or removed is not told later: what is still due of it is dropped.
