---
packages: @parcha/agentrun, @parcha/agentrun-serve
kind: fix
---
A hosted `agentrun codex` agent's box no longer asks for the dev image at 4 vCPU and 8 GiB, and the CLI no longer re-saves an older agent's computer. On a hosted server whose agent save allowed that size while its launch check allowed less, the re-saved agent could not start until its computer was edited back. The Codex session no longer starts the dev image's PostgreSQL and Valkey, no longer adds their URLs or a run's git identity to model commands, and no longer adds the long-command note to a thread's instructions. The change comes back once a host's save and launch agree on a box's size.
