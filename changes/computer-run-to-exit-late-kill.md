---
packages: @parcha/agentrun-computer
kind: fix
---
A hosted computer's root step (install, start, a read copy, an upload through exec) whose vendor exec answered only after the step's bound or its caller's abort left the process that exec started running, with no one waiting for it: the step had already failed as timed out or aborted. That process is now killed as soon as the late exec answers, as the daemon's bridge already did for its own late start.
