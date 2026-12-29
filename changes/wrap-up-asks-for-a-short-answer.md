---
packages: @parcha/agentrun-kernel, @parcha/agentrun-serve
kind: fix
---
A run's budget wrap-up no longer reads as leave to decline the task. The budget note ("About $X left of this run's budget: finish now with your answer.", or before any priced request "This run's budget is about $X, enough for little work: answer as soon as you can.") and the tool gate's "Budget nearly spent: stop calling tools and answer now from what you have." each end with one more sentence: "Don't decline the task because of the budget: give the most useful short answer you can, and if the full task needs more, say what raising the run's budget would add." Before, a run whose cap was below one step and an answer read the note before its first request, and a model could decline the whole task over the budget. Only the budget is ruled out as a reason: a refusal for any other reason (policy, safety) still stands. The free-model request note is unchanged.
