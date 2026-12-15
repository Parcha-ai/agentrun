---
packages: @parcha/agentrun-serve
kind: fix
---
A value the run channel cannot carry (a cycle, or a promise inside it) now fails only the call, answer or post that held it, never the process. Before, such an answer was encoded outside the channel's guard: the throw went unhandled, which exits a runner (and every run on it) or a run's own process. Now that call is rejected with a `TypeError` ("an answer cannot cross to the other process: ..."), in the same words as an answer that cannot serialize, and the channel goes on. An error that cannot be encoded crosses as its name and message.

A call whose arguments cannot be encoded is rejected as before and now leaves no call waiting. `post` still throws such arguments to its caller, so a journal stage that cannot cross still fails. The new `tryPost` skips them instead. The run's process's live-state poll and a handed signal's abort use it: a timer or a listener has no caller to tell. An abort whose reason cannot be carried still aborts the other side's signal, without its reason.
