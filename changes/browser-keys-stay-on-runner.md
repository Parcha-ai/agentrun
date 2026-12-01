---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: fix
---
A browser vendor's account keys (`BROWSERBASE_API_KEY`, `BROWSERBASE_PROJECT_ID`, `KERNEL_API_KEY`) now stay with the runner. A run that grants `browser` is no longer handed them in its environment or its process's keys, and that includes a run that carries its own browser key. The runner opens the vendor's sessions on those keys for the run, and the run's browser tool reaches them through it. The run gets each session's CDP URL, never the key. A first saved sign-in is made at the vendor on the runner's keys too.
- Code a run executes (a code node, a shell command, an extension) no longer finds these variables in its environment. Under uid isolation it cannot read them from the runner's process either; a run that runs as the runner's own user (`AGENTRUN_RUN_USER=same`) still can. A browser key a run carries with its launch is still the one its sessions open on: its runner uses it in place of the server's.
- Through the runner, a run reaches only its own run's sessions on the vendor's account. Another run's session is not running to it and has no CDP URL, usage or downloads, and closing it does nothing. A session's profile is the sign-in the runner handed the run, or none.
- The sessions a run's process opened and left open end at its claim's release, and the run's end deletes any of its sessions still at the vendor. A Kernel session, which ends only on idle time, is deleted at its lifetime.
- An error a vendor answers with reaches the run with the claim's keys cut out in every form, at any depth of the error.
- A vendor CDP URL with an account key in its query (`apiKey`, `api_key`, `key`, in any case) or a user and password in it is refused.
