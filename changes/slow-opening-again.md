---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-acp
kind: fix
---
An agent that does not start or open its session in time is ended and started once more, as long as no model request has been asked for. One slow step failed the run before, and a session slow to load was given up for a new one.
