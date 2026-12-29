---
packages: @parcha/agentrun-serve
kind: fix
---
A run with a wake set asks its person once, where they read. The `wake` tool's description now says before anything is asked that `ask_person` asks nobody while a wake is set, that the question goes into the same message as its news, that nothing which needs the answer is done before the person gives it, and that one reminder is enough. What `ask_person` answers such a run names the place the person reads, and only without one the last words of the turn. The description also says when a task is over: when what was asked is true, not when it was told or handed on. Only with `AGENTRUN_RUN_WAKES=1`.
