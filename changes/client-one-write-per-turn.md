---
packages: @parcha/agentrun-computer
kind: fix
---
`DaemonClient` writes the requests made in one turn of the event loop to its stream together (cork, then uncork once the turn ends). Over a transport whose each write is a round trip, such as E2B's `sendStdin`, a caller's requests made at once (a command's two reads and its wait, a workspace file call's stats) now cost one round trip instead of two: the first went alone and the rest followed in the next write.
