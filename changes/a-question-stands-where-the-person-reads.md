---
packages: @parcha/agentrun-serve
kind: fix
---
What `ask_person` answers a run that has a wake set now says where the question goes: once, to the place its person reads, such as the thread or the mail the run writes to them in, and only without one as the last words of the turn. Only with `AGENTRUN_RUN_WAKES=1`.
