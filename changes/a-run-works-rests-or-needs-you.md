---
packages: @parcha/agentrun-serve
kind: feature
---
The console says in three words how a run stands: Working, Resting (with its next wake, if there is one, or who stopped it) and Needs you (with the reason: a question, an approval, its cap, or a turn that failed, broke off or never started). A run whose turn ended reads Resting, where it read Completed, Sleeping or Stopped before. The API's statuses are unchanged.
