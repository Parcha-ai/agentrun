---
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-claude
kind: feature
---
A run's own process (run-child.js) starts with its young generation capped at 4 MiB a semi-space (`--max-semi-space-size=4`), so it holds about 55 MiB less private memory: on the faux model in a 2 GB, 1 vCPU scope, at its first turn, a pi run's process goes from 150 to 92 MiB, a Codex run's from 169 to 108 and a Claude Agent run's from 174 to 121. V8 sized the young generation from the heap limit (32 MiB a semi-space on a 2 GB host), filled it while the process loaded its modules, and kept it, empty, between collections. A step that allocates a lot costs up to about 11% more cpu; a light one costs the same. `AGENTRUN_RUN_SEMI_SPACE_MIB` (1 to 64) on the runner sets another size.
The process also imports the workflow, SDK, native and pane loops and the CLI spec only for a run that runs on them, and pi's adapter takes the Anthropic policy from the new `@parcha/agentrun-harness-claude/policy` entry instead of the package's whole entry: a pi or Codex run's process loads about 160 fewer modules (1.5 MiB of source) and starts 0.2 to 0.4 s sooner on one vCPU.
