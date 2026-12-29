---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: fix
---
The lines nobody asked for that a computer sends now count over all its connections. Once they come to more than 2,000, or 8 MiB, the computer is given up as after two connections ended for them, even when each connection closed by itself. A line over 1 MiB on a connection the server opened counts as one such connection. A computer you attached yourself is then closed with `4400`: update its driver and pair it again. A computer that only loses its connection is connected again as before.
