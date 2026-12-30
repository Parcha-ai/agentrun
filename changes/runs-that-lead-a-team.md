---
packages: @parcha/agentrun-serve
kind: feature
---
A run can lead a team. An agent that grants the tool `team` and lists agents in `tool_settings.team.agents` starts runs of them (its workers), reads what they did, messages and stops them. A worker starts nobody, never has more rights than its lead, and stays on the revision its lead was compared with. At most 5 workers are open at once and 20 started in all; under a spend cap, each worker gets a cap that fits in what is left of the lead's.
- The lead is woken when a worker ends, asks or stops at its cap. The message names the worker's run and its state, never its words.
- A person's stop of the lead ends its workers, one on its way too. A lead that ends by itself leaves them running.
- Off by default: `AGENTRUN_RUN_TEAMS=1`, with `AGENTRUN_RUN_WAKES=1`.
