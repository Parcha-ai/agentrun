---
packages: @parcha/agentrun-serve
kind: fix
---
A pane start no longer joins a pane that has been asked to stop. Before, `agentrun codex` (or `pi`, `claude`, `agy`) run right after `agentrun runs stop` on that pane was answered with the pane still winding down (`existing: true`), and the session ended under the person a moment later. A pane with a stop or cancel asked of it is now no pane to join. If it has not started (queued, or parked holding nothing), the start makes a new pane in its place, and the old one ends at its next claim as before. If it is still running, the start is refused with `agent_not_runnable` and one line: the agent's pane is still stopping, start again once it has ended, and `agentrun runs get RUN_ID` shows it. No second pane is started on the agent's workspace beside a running one. A stop that was refused leaves the pane joinable, as before.
