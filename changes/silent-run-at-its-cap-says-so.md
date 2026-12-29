---
packages: @parcha/agentrun-serve
kind: fix
---
A run whose model ended its turn with no answer, when the run's spend cap (`max_cost_usd`) left no room to ask it again, now says so in one line at the end of its timeline. The run's status, `stopped_for` and every other field stay as they were.
