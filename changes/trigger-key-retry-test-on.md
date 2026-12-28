---
packages: @parcha/agentrun-serve
kind: ci
---
The test that a run now's key, retried after its firing left the trigger's history, answers that firing for a day runs again. Three trigger tests stay off and now say why: a full server queues a firing's run instead of refusing it, and a trigger's history keeps the firing of a run that has not ended and can list more than 200 firings.
