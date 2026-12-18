---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel
kind: fix
---
Runs with live usage enabled wait up to ten seconds in total for accepted tool price reports before committing the end. If a runner is lost during a stop, the next runner can book an open job from its matching priced receipt without starting the agent again. Missing or failed reports stay unpriced and prevent final usage. Runs without live usage keep their existing billing behavior.
