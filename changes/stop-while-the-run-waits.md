---
packages: @parcha/agentrun
kind: fix
---
In `agentrun claude`, `x` on a background command while the run waits for an answer, or is paused, now says so and what to do. Before, it said only "not connected to the run".
