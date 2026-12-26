---
packages: @parcha/agentrun-serve
kind: fix
---
A repository checked out into a run's folder, or cloned into an agent's workspace, is kept for the next start only once the command that wrote it has answered. A checkout that could not be confirmed is left as it is: the run is told so and what to do with work that must last, and its next start moves that folder aside whole, names it, and checks the repository out afresh. Two panes that clone an agent's repository at the same moment end with one `.git`, and both are told what is there. A command cut by its time limit or a stop says beside its log's path when the log may be incomplete. Checkouts and clones made before stay as they are.
