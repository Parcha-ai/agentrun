---
packages: @parcha/agentrun-computer
kind: feature
---
`HostedProvider.admit(id)` says whether an Archil sandbox that outlives a run may be used: it starts computerd where none runs, then checks from inside that nothing there reaches the outside. A sandbox in which Archil starts a program of its own is refused (`ArchilHost.services`). Nothing calls it yet, and today's computers are unchanged.
