---
packages: @parcha/agentrun-serve
kind: fix
---
The attach relay between a server and a runner in a process of its own now bounds what it holds for each side: once 4 MiB written to one side is still unsent, it stops reading the other side, and reads it again once that side's queue is down to 1 MiB, so a sender whose peer stops reading waits on its own socket instead of growing the server's memory. A side paused this way is not closed as idle. Should one side's queue still pass 16 MiB, the relay closes both sides with `1008`, which a driver dials again after, and logs `computer_relay_overflow` or `machine_relay_overflow` naming the side that did not read. Interactive sessions and large steady transfers are unchanged.
