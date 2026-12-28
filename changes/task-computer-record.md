---
packages: @parcha/agentrun-serve
kind: feature
---
The store keeps a record of the computers that live as long as a coding task (`store.taskComputers`): one row a task, with its workspace, its state, the machine it has, how long its machines ran, and two counters, one for each runner that takes it over and one for each machine it gets. A task's name is its workspace's own, and no other workspace finds or takes over its computer. A machine is started only while the task's own running time and the most that may run at once allow it. One change of a row's state is made at a time, whichever server makes it, and a server that lost its hold writes nothing more. Each write leaves an event that says what was done and who asked. No server or runner uses it yet, and the release before reads and writes neither of its two tables.

Migration `0053_task_computers.sql` (expand).
