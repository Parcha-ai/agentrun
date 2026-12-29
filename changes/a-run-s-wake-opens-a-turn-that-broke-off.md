---
packages: @parcha/agentrun-serve
kind: feature
---
With `AGENTRUN_RUN_WAKES` on, a wake that a run set on itself also opens the run when its last turn broke off by itself, or stopped at its model login's plan limit, and nobody stopped it. After three such openings in a row with no answer the run waits for its person, and its summary says so. A run that a person stopped or cancelled still goes on only with a person's message.
