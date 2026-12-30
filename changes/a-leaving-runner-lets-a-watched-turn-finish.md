---
packages: @parcha/agentrun-serve
kind: fix
---
A runner that closes no longer cuts the turn of a run with a terminal attached (Codex, Claude Code). The turn finishes within the drain, as an unattached run's does: a long command's output is kept, and its model request is never sent again. Once the turn is over the runner hands the run on at once, its computer kept, and the terminal reconnects to the next claim.
- A run with a terminal attached and no turn working is still handed on at once, and so is one whose turn waits only for the person's answer.
- A turn still working at the drain's bound (`--drain-timeout`) is stopped there and resumed by the next claim, as before.
- A run with pi's terminal attached is not handed on when its turn ends: as before, the runner waits for the terminal to leave, or for the drain's bound.
