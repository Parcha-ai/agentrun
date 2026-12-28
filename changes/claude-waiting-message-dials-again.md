---
packages: @parcha/agentrun
kind: fix
---
In `agentrun claude`, a message typed at a paused run goes in by itself when the run takes long to wake. Before, the terminal stopped trying after about two minutes, until something else was typed.
