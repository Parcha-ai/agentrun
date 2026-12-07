---
packages: @parcha/agentrun-serve
kind: fix
---
A Codex pane's command that 1Password answered only after the relay's 30-second deadline had refused it is now on the run's timeline as refused (`1Password answered after its command was refused at its deadline`), not granted, and no command is given the value. A grant in time shows as granted again. `secretExec` reads the names before the grant, so the grant is the last thing a command waits on. The Codex leak test's sandbox now reports sh as its shell, as a hosted box's does, so the model's commands reach the relay as `/bin/sh -c`, as they do hosted.
