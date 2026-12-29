---
packages: @parcha/agentrun
kind: fix
---
Joining a run that waits for a person before it has a session (`agentrun claude --run RUN`, and the same with `codex`, `pi`, `grok` and `muse`) now says what it waits for: the question it asked, with the command that answers it, or the approval it needs. The command waits as long as the run waits for that person, instead of giving up after ten minutes.
