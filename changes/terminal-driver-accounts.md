---
packages: @parcha/agentrun-serve
kind: fix
---
On runners with UID isolation, all terminals of one Claude Code or agy pane now share a single runner account. Parking the pane returns the account after the conversation is saved. Waking it restores that conversation in a fresh folder. Update an independently installed `agentrun-jail` alongside the runner. An older jail that rejects terminal sessions fails the startup check before attach.
