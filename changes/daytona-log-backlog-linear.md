---
packages: @parcha/agentrun-computer
kind: fix
---
A Daytona computer's log stream now drains a backlog of lines in time linear in its length. Lines that arrive while the reader is behind wait in a queue, and each one used to be taken off with shift(), which moves every line after it. A backlog of 50,000 lines held the runner's event loop for 2-3 s, and 100,000 for about 8 s, while its claims could not renew. The lines already read are let go once they are half the queue, so a reader that stays a little behind keeps only what it has still to read.
