---
packages: @parcha/agentrun-harness-acp
kind: fix
---
A stop and a close clear the timer of their wait as soon as the turn or the agent has ended. Before, it stayed set for up to 3 or 5 seconds and could keep the process alive that long.
