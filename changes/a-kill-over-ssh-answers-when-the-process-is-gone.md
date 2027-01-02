---
packages: @parcha/agentrun-computer
kind: fix
---
A kill on a computer reached over SSH waits up to 15 s for its kill command's answer. When no answer comes, `killConfirmed()` is false, and a command that ran past its bound says the process may still be running.
