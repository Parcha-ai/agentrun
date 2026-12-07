---
packages: @parcha/agentrun-kernel
kind: fix
---
The model proxy's caller check no longer admits a pin's child that kept the session's socket across its exec and let go of it while the check was still reading the host's other processes. The check reads the session's own processes and the processes below them first, and judges a holder the moment it reads one holding the socket, rather than once it has read every process of the user. On a busy host that walk takes hundreds of milliseconds (about 1,800 processes and 20,000 open files on the one measured), and a child that let go inside it was admitted.
