---
packages: @parcha/agentrun-serve
kind: fix
---
A 1Password read that fails drops only the client it came from. A failure that came late from an older client used to drop the client made since too, so the next read signed in again for nothing.
