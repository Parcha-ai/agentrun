---
packages: @parcha/agentrun-serve
kind: fix
---
A webhook trigger with `conversation: true` forgets its threads in the same write that moves it to another agent. Before, the threads were forgotten in a second write after the move, so a failed write, or an event between the two, still sent the thread's next event to the run of the agent it left. A thread's event read before the move now writes nothing and is read again: its thread has no run, so an event that opens starts a run of the agent it moved to. `max_active_runs` now counts a thread's run that a later event opened again after it completed, once its first event has left the trigger's history. Before, such a run went uncounted, and a trigger at its cap could start another thread's run beside it. The run stays counted after the trigger moves, and a thread whose run is working is never dropped by the 30-day or 1,000-thread keep.
