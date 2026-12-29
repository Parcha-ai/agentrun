---
packages: @parcha/agentrun-serve
kind: feature
---
A run that has a wake set no longer waits on `ask_person`. The tool answers at once that a question doesn't hold the run; the agent writes the question as the last words of its turn, the run sleeps, its wakes reach it, and the person's answer is a message like any other. Such a run asks for nothing in its status: no `input_required`, no `run.needs_input`. A run with no wake set waits on its question as before, and approvals and budgets hold every run as before. Only with `AGENTRUN_RUN_WAKES=1`.
