---
packages: @parcha/agentrun-kernel
kind: fix
---
On a computer, `bash`'s description now says that a program the command leaves running (with `&`, `nohup` or `setsid`) is ended with it, and that `bash_background` keeps one running. The answer to a `bash_background` start now says that the process is ended when the run ends. With any other shell, `bash`'s description is unchanged.
