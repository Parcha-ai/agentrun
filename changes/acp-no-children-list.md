---
packages: @parcha/agentrun-harness-acp
kind: fix
---
On a Linux kernel built without `CONFIG_PROC_CHILDREN`, which keeps no list of a process's children, an agent whose own tools are refused is watched too, and Grok Build starts. There the watch reads every process's parent instead. Before, Grok Build was refused on such a host, and Antigravity and Muse Code ran with their own tools refused but no watch of the processes they start. A look takes longer there, about 60 ms on a busy host with 2,000 processes, so the looks take at most a quarter of the time: every 100 ms on a host with a few hundred processes, less often on a fuller one. On Linux, where neither the lists nor every process's parent can be read (no lists, and a /proc mounted with `hidepid`), such an agent is no longer started; elsewhere nothing changes.
