---
packages: @parcha/agentrun-serve
kind: fix
---
The store no longer keeps a record of computers that outlive a run (`store.taskComputers`): no server or runner ever used it. Its two tables, `task_computers` and `task_computer_events`, are empty and stay for now, so a server can still go back to an earlier release. A later release drops them. An upgrade needs nothing.
