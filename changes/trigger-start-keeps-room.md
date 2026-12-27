---
packages: @parcha/agentrun-serve
kind: fix
---
A run started for a trigger's firing no longer takes the trigger over `max_active_runs` when several servers share one store. The write that starts the run now checks again, under the trigger's row lock, whether the firing still has its place. A slow start whose place another server has given away is refused with the same `not_due` error the early check gives, and leaves no run or computer behind. A trigger without `max_active_runs` starts as before.
