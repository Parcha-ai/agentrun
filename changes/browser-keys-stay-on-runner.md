---
packages: @parcha/agentrun-serve
kind: fix
---
A browser vendor's account keys (`BROWSERBASE_API_KEY`, `BROWSERBASE_PROJECT_ID`, `KERNEL_API_KEY`) now stay with the runner: a run that grants `browser` is no longer handed them in its environment or its process's keys, and that includes a run that carries its own browser key. The runner opens the vendor's sessions on those keys for the run, and the run's browser tool reaches them through it; the run gets each session's CDP URL, never the key. A first saved sign-in is made at the vendor on the runner's keys too.
- Code a run executes (a code node, a shell command, an extension) can no longer read these variables. A browser key a run carries with its launch is still the one its sessions open on: its runner uses it in place of the server's.
