---
packages: @parcha/agentrun-kernel
kind: fix
---
The model proxy's peer check no longer holds its host's event loop while it walks /proc. It used to read 32 processes at a time, and a process's whole fd table at once. On a host with a thousand processes of the user, each with dozens of open files, that held the loop for 100 ms and more at a time, and a terminal pane's pty host shares that loop. The walk now lets the loop run once 4 ms have passed, within one process's fd table too, and lists /proc and parses the TCP tables off the loop or in slices of their own. On a synthetic walk of 1,200 processes of 60 files each, plus one of 4,000 files (1.8 s of reads), the longest hold went from 107-123 ms of CPU to 7.5-9.2 ms. The walk takes as long as before. It reads the same processes, fd tables and threads in the same order, rescans as before, and decides the same.
