---
packages: @parcha/agentrun-serve
kind: fix
---
The console no longer shows a tool call that was cut off by a stop as a failure. On a run's timeline it reads "Stopped" in the neutral chip a cancelled run has, not the red "Error"; the steps beside a run's screen do not draw it in red, a race lane does not count it as failed, and a look-back does not mark it "(failed)". A run's trace gives such a call the status `interrupted` instead of `failed`. A call that failed by itself stays red, and one denied or refused before it ran still reads "Refused".
