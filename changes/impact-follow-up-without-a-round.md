---
packages: @parcha/agentrun-serve
kind: fix
---
An agent's learning `impact` leaves out every completed run that a message, a trigger or one of its own wakes opened again after it answered, also when that follow-up kept no learning of its own: its end-of-run step kept nothing, the agent's learning was reset in between, or the run only uses what was learned or has learning off. Before, such a run counted at its first answer's time or with its waiting time in it. It is told from the run's claims and messages, never by reading its journal. A run whose learning cost was still pending when a follow-up opened it again now reads its cost and its billable cost as unknown, never as its first answer's alone.
