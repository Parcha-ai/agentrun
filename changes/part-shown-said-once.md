---
packages: @parcha/agentrun
kind: fix
---
`agentrun claude` no longer repeats that only the latest part of a long run's conversation is shown each time it reconnects. After the first history it says so only when more was said while it was away than it can show.
